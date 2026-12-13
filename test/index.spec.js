// CalDAV protocol + API regression suite.
//
// Two local-runtime constraints shape this file:
//
// 1. The local workerd build rejects non-standard HTTP methods at Request
//    construction ("Invalid HTTP method string: MKCALENDAR"), so PROPFIND /
//    REPORT / MKCALENDAR are issued as POST + X-Method-Override — a path the
//    worker supports natively for proxy compatibility. Downstream the
//    handler dispatch is identical.
// 2. The worker enforces URL ownership (`/user/...` must match the
//    authenticated user), so every request is made with real registered
//    users and Basic Auth. (The original suite used anonymous requests,
//    which could never pass the owner check.)
//
// The suite describes ordered, stateful flows and shares storage (see
// isolatedStorage: false in vitest.config.js); it is consolidated into this
// single file deliberately — parallel test files would share one D1 and
// fight over the bootstrap user.
import { SELF, env, applyD1Migrations } from 'cloudflare:test';
import { describe, it, expect, beforeAll } from 'vitest';
import { getEventsByUids } from '../src/db';
import schemaSql from '../migrations/001_schema.sql?raw';
import rruleSql from '../migrations/003_add_has_rrule.sql?raw';

const ADMIN = { username: 'admin', password: 'admin-pass-123' };
const DAV = { username: 'davuser', password: 'dav-pass-123' };
const DAV_PATH = `/${DAV.username}/default/`;

const auth = (u, p) => 'Basic ' + btoa(`${u}:${p}`);

function makeIcs(uid, summary, start, end) {
	return [
		'BEGIN:VCALENDAR',
		'VERSION:2.0',
		'PRODID:-//Test//EN',
		'BEGIN:VEVENT',
		`UID:${uid}`,
		`SUMMARY:${summary}`,
		`DTSTART:${start}`,
		`DTEND:${end}`,
		'END:VEVENT',
		'END:VCALENDAR',
	].join('\r\n') + '\r\n';
}

function makeRecurringIcs(uid, summary, start, end, rrule = 'FREQ=WEEKLY') {
	return makeIcs(uid, summary, start, end)
		.replace('END:VEVENT', `RRULE:${rrule}\r\nEND:VEVENT`);
}

async function register(username, password, adminPassword) {
	return await SELF.fetch('http://localhost/api/register', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ username, password, adminPassword }),
	});
}

function putEvent(user, uid, ics, extraHeaders = {}) {
	return SELF.fetch(`http://localhost/${user.username}/default/${uid}.ics`, {
		method: 'PUT',
		headers: {
			Authorization: auth(user.username, user.password),
			'Content-Type': 'text/calendar; charset=utf-8',
			...extraHeaders,
		},
		body: ics,
	});
}

function getEvent(user, uid) {
	return SELF.fetch(`http://localhost/${user.username}/default/${uid}.ics`, {
		headers: { Authorization: auth(user.username, user.password) },
	});
}

// WebDAV method via the worker's X-Method-Override support (see header note).
function dav(method, path, { headers = {}, body, user = DAV } = {}) {
	return SELF.fetch(`http://localhost${path}`, {
		method: 'POST',
		headers: {
			'X-Method-Override': method,
			Authorization: auth(user.username, user.password),
			...headers,
		},
		body,
	});
}

function splitSql(sql) {
	return sql.split(';').map((s) => s.replace(/--[^\n]*/g, '').trim()).filter(Boolean);
}

beforeAll(async () => {
	await applyD1Migrations(env.CALDAV_DB, [
		{ name: '001_schema.sql', queries: splitSql(schemaSql) },
		{ name: '003_add_has_rrule.sql', queries: splitSql(rruleSql) },
	]);
});

describe('API routes (missing-await regression)', () => {
	it('bootstrap: registers the first user without an admin password', async () => {
		const resp = await register(ADMIN.username, ADMIN.password);
		expect(resp.status).toBe(201);
		expect((await resp.json()).username).toBe(ADMIN.username);
	});

	it('rejects invalid JSON bodies with 400', async () => {
		const resp = await SELF.fetch('http://localhost/api/register', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: 'not json',
		});
		expect(resp.status).toBe(400);
	});

	it('requires the admin password once a user exists', async () => {
		const noPw = await register('eve', 'eve-pass-123');
		expect(noPw.status).toBe(400);
		const wrongPw = await register('eve', 'eve-pass-123', 'wrong-admin-password');
		expect(wrongPw.status).toBe(403);
	});

	it('registers the CalDAV test user with the admin password', async () => {
		const resp = await register(DAV.username, DAV.password, ADMIN.password);
		expect(resp.status).toBe(201);
	});
});

describe('MKCALENDAR', () => {
	it('creates a calendar (201) and rejects duplicates (409)', async () => {
		const created = await dav('MKCALENDAR', `/${DAV.username}/work/`, {
			body: `<?xml version="1.0" encoding="utf-8"?>
<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:set><D:prop><D:displayname>Work</D:displayname></D:prop></D:set>
</C:mkcalendar>`,
		});
		expect(created.status).toBe(201);
		const dup = await dav('MKCALENDAR', `/${DAV.username}/work/`);
		expect(dup.status).toBe(409);
	});
});

describe('OPTIONS', () => {
	it('advertises DAV compliance and allowed methods', async () => {
		const resp = await SELF.fetch(`http://localhost${DAV_PATH}`, {
			method: 'OPTIONS',
			headers: { Authorization: auth(DAV.username, DAV.password) },
		});
		expect(resp.status).toBe(200);
		expect(resp.headers.get('DAV')).toContain('calendar-access');
		expect(resp.headers.get('Allow')).toContain('PROPFIND');
		expect(resp.headers.get('Allow')).toContain('REPORT');
		expect(resp.headers.get('Allow')).toContain('MKCALENDAR');
	});
});

describe('PUT / GET / DELETE events (atomic upsert, consistent ETags)', () => {
	it('creates via PUT (201) and updates via PUT (204)', async () => {
		const created = await putEvent(DAV, 'evt-1', makeIcs('evt-1', 'Meeting', '20261213T100000Z', '20261213T110000Z'));
		expect(created.status).toBe(201);
		const updated = await putEvent(DAV, 'evt-1', makeIcs('evt-1', 'Meeting v2', '20261213T100000Z', '20261213T113000Z'));
		expect(updated.status).toBe(204);
	});

	it('PUT to a nonexistent calendar returns 404', async () => {
		const resp = await SELF.fetch(`http://localhost/${DAV.username}/no-such-cal/evt-x.ics`, {
			method: 'PUT',
			headers: { Authorization: auth(DAV.username, DAV.password), 'Content-Type': 'text/calendar; charset=utf-8' },
			body: makeIcs('evt-x', 'X', '20261213T100000Z', '20261213T110000Z'),
		});
		expect(resp.status).toBe(404);
	});

	it('PUT ETag matches the ETag served by GET (same stored format)', async () => {
		const put = await putEvent(DAV, 'evt-2', makeIcs('evt-2', 'Lunch', '20261213T120000Z', '20261213T130000Z'));
		expect(put.status).toBe(201);
		const etag = put.headers.get('ETag');
		expect(etag).toMatch(/^"\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}"$/);
		const get = await getEvent(DAV, 'evt-2');
		expect(get.status).toBe(200);
		expect(get.headers.get('ETag')).toBe(etag);
	});

	it('If-Match: stale ETag → 412, current ETag → 204', async () => {
		const created = await putEvent(DAV, 'evt-3', makeIcs('evt-3', 'Gym', '20261214T080000Z', '20261214T090000Z'));
		expect(created.status).toBe(201);
		const current = created.headers.get('ETag');

		const stale = await putEvent(DAV, 'evt-3', makeIcs('evt-3', 'Gym v2', '20261214T080000Z', '20261214T093000Z'), { 'If-Match': '"2000-01-01 00:00:00"' });
		expect(stale.status).toBe(412);

		const ok = await putEvent(DAV, 'evt-3', makeIcs('evt-3', 'Gym v3', '20261214T080000Z', '20261214T093000Z'), { 'If-Match': current });
		expect(ok.status).toBe(204);
	});

	it('If-None-Match: * refuses to overwrite an existing event', async () => {
		const resp = await putEvent(DAV, 'evt-3', makeIcs('evt-3', 'Gym v4', '20261214T080000Z', '20261214T093000Z'), { 'If-None-Match': '*' });
		expect(resp.status).toBe(412);
	});

	it('GET returns 404 for unknown events', async () => {
		const resp = await getEvent(DAV, 'no-such-event');
		expect(resp.status).toBe(404);
	});

	it('DELETE removes the event; re-DELETE returns 404', async () => {
		const del = await SELF.fetch(`http://localhost${DAV_PATH}evt-3.ics`, {
			method: 'DELETE',
			headers: { Authorization: auth(DAV.username, DAV.password) },
		});
		expect(del.status).toBe(204);
		const gone = await getEvent(DAV, 'evt-3');
		expect(gone.status).toBe(404);
		const again = await SELF.fetch(`http://localhost${DAV_PATH}evt-3.ics`, {
			method: 'DELETE',
			headers: { Authorization: auth(DAV.username, DAV.password) },
		});
		expect(again.status).toBe(404);
	});
});

describe('PROPFIND', () => {
	it('lists the user’s calendars (Depth 1)', async () => {
		const resp = await dav('PROPFIND', `/${DAV.username}/`, {
			headers: { Depth: '1' },
			body: `<?xml version="1.0" encoding="utf-8"?>
<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><D:displayname/><D:resourcetype/><D:getctag/></D:prop>
</D:propfind>`,
		});
		expect(resp.status).toBe(207);
		const text = await resp.text();
		expect(text).toContain(DAV_PATH);
		expect(text).toContain(`/${DAV.username}/work/`);
		expect(text).toContain('Work');
	});

	it('lists events inside a calendar', async () => {
		const resp = await dav('PROPFIND', DAV_PATH);
		expect(resp.status).toBe(207);
		const text = await resp.text();
		expect(text).toContain('evt-1.ics');
		expect(text).toContain('evt-2.ics');
		expect(text).not.toContain('evt-3.ics'); // deleted earlier
	});

	it('serves principal discovery at /.well-known/caldav', async () => {
		const resp = await dav('PROPFIND', '/.well-known/caldav', {
			body: `<?xml version="1.0" encoding="utf-8"?>
<D:propfind xmlns:D="DAV:"><D:prop><D:current-user-principal/></D:prop></D:propfind>`,
		});
		expect(resp.status).toBe(207);
		const text = await resp.text();
		expect(text).toContain('current-user-principal');
		expect(text).toContain(`/${DAV.username}/`);
	});
});

describe('REPORT', () => {
	it('calendar-multiget returns etag + calendar-data, 404 for missing hrefs', async () => {
		const body = `<?xml version="1.0" encoding="utf-8"?>
<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><D:getetag/><C:calendar-data/></D:prop>
  <D:href>${DAV_PATH}evt-1.ics</D:href>
  <D:href>${DAV_PATH}evt-2.ics</D:href>
  <D:href>${DAV_PATH}missing.ics</D:href>
</C:calendar-multiget>`;
		const resp = await dav('REPORT', DAV_PATH, { body });
		expect(resp.status).toBe(207);
		const text = await resp.text();
		expect(text).toContain('evt-1.ics');
		expect(text).toContain('evt-2.ics');
		expect(text).toContain('BEGIN:VEVENT');
		expect(text).toContain('404 Not Found');
	});

	it('calendar-query time-range includes recurring masters, filters one-shots', async () => {
		// Master of a weekly event started in 2020 → must still be returned.
		await putEvent(DAV, 'rr-weekly', makeRecurringIcs('rr-weekly', 'Weekly sync', '20200105T090000Z', '20200105T093000Z'));
		// One-shot from 2020 → outside the window.
		await putEvent(DAV, 'old-once', makeIcs('old-once', 'Old one-shot', '20200106T100000Z', '20200106T110000Z'));
		// One-shot inside the window.
		await putEvent(DAV, 'in-window', makeIcs('in-window', 'December', '20261210T080000Z', '20261210T090000Z'));
		// Recurring event that only starts after the window.
		await putEvent(DAV, 'rr-future', makeRecurringIcs('rr-future', 'Future weekly', '20270104T090000Z', '20270104T093000Z'));

		const body = `<?xml version="1.0" encoding="utf-8"?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><D:getetag/></D:prop>
  <C:filter>
    <C:comp-filter name="VCALENDAR">
      <C:comp-filter name="VEVENT">
        <C:time-range start="20261201T000000Z" end="20261231T235959Z"/>
      </C:comp-filter>
    </C:comp-filter>
  </C:filter>
</C:calendar-query>`;
		const resp = await dav('REPORT', DAV_PATH, { body });
		expect(resp.status).toBe(207);
		const text = await resp.text();
		expect(text).toContain('rr-weekly.ics');   // recurring: master predates window
		expect(text).toContain('in-window.ics');  // one-shot overlapping window
		expect(text).not.toContain('old-once.ics');   // one-shot before window
		expect(text).not.toContain('rr-future.ics');   // recurring starts after window
	});

	it('sync-collection returns all events with a sync-token', async () => {
		const body = `<?xml version="1.0" encoding="utf-8"?>
<D:sync-collection xmlns:D="DAV:">
  <D:prop><D:getetag/></D:prop>
  <D:sync-token/>
</D:sync-collection>`;
		const resp = await dav('REPORT', DAV_PATH, { body });
		expect(resp.status).toBe(207);
		const text = await resp.text();
		expect(text).toContain('sync-token');
		expect(text).toContain('evt-1.ics');
	});
});

describe('getEventsByUids (multiget bulk lookup)', () => {
	it('returns matching events and skips unknown uids', async () => {
		const cal = await env.CALDAV_DB.prepare('SELECT * FROM calendars WHERE path = ?').bind(DAV_PATH).first();
		expect(cal).not.toBeNull();
		const events = await getEventsByUids(env.CALDAV_DB, cal.id, ['evt-1', 'evt-2', 'missing']);
		expect(events.map((e) => e.uid).sort()).toEqual(['evt-1', 'evt-2']);
	});

	it('stores the has_rrule flag for recurring events', async () => {
		const row = await env.CALDAV_DB.prepare('SELECT has_rrule FROM events WHERE uid = ?').bind('rr-weekly').first();
		expect(row.has_rrule).toBe(1);
		const once = await env.CALDAV_DB.prepare('SELECT has_rrule FROM events WHERE uid = ?').bind('in-window').first();
		expect(once.has_rrule).toBe(0);
	});

	it('handles more uids than one D1 query can bind (chunking)', async () => {
		const cal = await env.CALDAV_DB.prepare('SELECT * FROM calendars WHERE path = ?').bind(DAV_PATH).first();
		const uids = [];
		const stmts = [];
		for (let i = 0; i < 250; i++) {
			const uid = `bulk-${i}`;
			uids.push(uid);
			stmts.push(
				env.CALDAV_DB.prepare(
					'INSERT INTO events (calendar_id, uid, ics_data, dtstart, dtend) VALUES (?, ?, ?, ?, ?)'
				).bind(cal.id, uid, makeIcs(uid, `Bulk ${i}`, '20270115T000000Z', '20270115T010000Z'), '20270115T000000Z', '20270115T010000Z')
			);
		}
		await env.CALDAV_DB.batch(stmts);
		const events = await getEventsByUids(env.CALDAV_DB, cal.id, uids);
		expect(events.length).toBe(250);
	});
});

describe('auth (PBKDF2 + cache bound to stored hash)', () => {
	it('rejects wrong passwords with 401', async () => {
		const resp = await SELF.fetch(`http://localhost${DAV_PATH}evt-1.ics`, {
			headers: { Authorization: auth(DAV.username, 'totally-wrong') },
		});
		expect(resp.status).toBe(401);
	});

	it('rejects requests for another user’s calendar with 403', async () => {
		const resp = await SELF.fetch(`http://localhost${DAV_PATH}evt-1.ics`, {
			headers: { Authorization: auth(ADMIN.username, ADMIN.password) },
		});
		expect(resp.status).toBe(403);
	});

	it('unauthenticated requests fall back to anonymous and fail the owner check', async () => {
		const resp = await SELF.fetch(`http://localhost${DAV_PATH}evt-1.ics`);
		expect(resp.status).toBe(403);
	});

	it('change-password invalidates the old password immediately', async () => {
		const carol = { username: 'carol', password: 'carol-pass-123' };
		const registered = await register(carol.username, carol.password, ADMIN.password);
		expect(registered.status).toBe(201);
		// Warm the auth cache with carol's current password.
		const warm = await dav('PROPFIND', `/${carol.username}/default/`, { user: carol });
		expect(warm.status).toBe(207);

		const change = await SELF.fetch('http://localhost/api/change-password', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Authorization: auth(carol.username, carol.password) },
			body: JSON.stringify({ oldPassword: carol.password, newPassword: 'carol-new-456' }),
		});
		expect(change.status).toBe(200);

		// The old credential was just verified (cache warm) — it must still
		// fail right away.
		const oldResp = await dav('PROPFIND', `/${carol.username}/default/`, { user: { ...carol, password: carol.password } });
		expect(oldResp.status).toBe(401);

		const newResp = await dav('PROPFIND', `/${carol.username}/default/`, { user: { ...carol, password: 'carol-new-456' } });
		expect(newResp.status).toBe(207);
	});
});
