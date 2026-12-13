// Regression tests for the batch 1 optimizations:
//  - /api/* handlers are awaited (previously every API route 500'd)
//  - PUT is a single atomic upsert whose ETag matches the GET/REPORT ETags
//  - calendar-multiget resolves hrefs via bulk lookup (getEventsByUids)
//  - the PBKDF2 auth cache is bound to the stored hash (instant invalidation)
//
// Only standard HTTP methods (POST/GET/PUT/DELETE) go through SELF.fetch:
// the local workerd build rejects WebDAV methods (PROPFIND/REPORT/MKCALENDAR)
// at Request construction, so REPORT-level coverage lands with the test-infra
// fix (batch 2). The multiget SQL itself is covered via direct db-layer calls.
import { SELF, env, applyD1Migrations } from 'cloudflare:test';
import { describe, it, expect, beforeAll } from 'vitest';
import { getEventsByUids } from '../src/db';
import schemaSql from '../migrations/001_schema.sql?raw';

const auth = (u, p) => 'Basic ' + btoa(`${u}:${p}`);

const ADMIN = { username: 'admin', password: 'admin-pass-123' };
const BOB = { username: 'bob', password: 'bob-pass-123' };
const BOB_PATH = `/${BOB.username}/default/`;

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

beforeAll(async () => {
	// Apply the project schema the same way `wrangler d1 migrations` would.
	const queries = schemaSql
		.split(';')
		.map((s) => s.replace(/--[^\n]*/g, '').trim())
		.filter(Boolean);
	await applyD1Migrations(env.CALDAV_DB, [{ name: '001_schema.sql', queries }]);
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

	it('registers a normal user with the admin password', async () => {
		const resp = await register(BOB.username, BOB.password, ADMIN.password);
		expect(resp.status).toBe(201);
	});
});

describe('PUT / GET / DELETE events (atomic upsert, consistent ETags)', () => {
	it('creates via PUT (201) and updates via PUT (204)', async () => {
		const created = await putEvent(BOB, 'evt-1', makeIcs('evt-1', 'Meeting', '20261213T100000Z', '20261213T110000Z'));
		expect(created.status).toBe(201);
		const updated = await putEvent(BOB, 'evt-1', makeIcs('evt-1', 'Meeting v2', '20261213T100000Z', '20261213T113000Z'));
		expect(updated.status).toBe(204);
	});

	it('PUT to a nonexistent calendar returns 404', async () => {
		const resp = await SELF.fetch(`http://localhost/${BOB.username}/no-such-cal/evt-x.ics`, {
			method: 'PUT',
			headers: { Authorization: auth(BOB.username, BOB.password), 'Content-Type': 'text/calendar; charset=utf-8' },
			body: makeIcs('evt-x', 'X', '20261213T100000Z', '20261213T110000Z'),
		});
		expect(resp.status).toBe(404);
	});

	it('PUT ETag matches the ETag served by GET (same stored format)', async () => {
		const put = await putEvent(BOB, 'evt-2', makeIcs('evt-2', 'Lunch', '20261213T120000Z', '20261213T130000Z'));
		expect(put.status).toBe(201);
		const etag = put.headers.get('ETag');
		expect(etag).toMatch(/^"\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}"$/);
		const get = await getEvent(BOB, 'evt-2');
		expect(get.status).toBe(200);
		expect(get.headers.get('ETag')).toBe(etag);
	});

	it('If-Match: stale ETag → 412, current ETag → 204', async () => {
		const created = await putEvent(BOB, 'evt-3', makeIcs('evt-3', 'Gym', '20261214T080000Z', '20261214T090000Z'));
		expect(created.status).toBe(201);
		const current = created.headers.get('ETag');

		const stale = await putEvent(BOB, 'evt-3', makeIcs('evt-3', 'Gym v2', '20261214T080000Z', '20261214T093000Z'), { 'If-Match': '"2000-01-01 00:00:00"' });
		expect(stale.status).toBe(412);

		const ok = await putEvent(BOB, 'evt-3', makeIcs('evt-3', 'Gym v3', '20261214T080000Z', '20261214T093000Z'), { 'If-Match': current });
		expect(ok.status).toBe(204);
	});

	it('If-None-Match: * refuses to overwrite an existing event', async () => {
		const resp = await putEvent(BOB, 'evt-3', makeIcs('evt-3', 'Gym v4', '20261214T080000Z', '20261214T093000Z'), { 'If-None-Match': '*' });
		expect(resp.status).toBe(412);
	});

	it('GET returns 404 for unknown events', async () => {
		const resp = await getEvent(BOB, 'no-such-event');
		expect(resp.status).toBe(404);
	});

	it('DELETE removes the event; re-DELETE returns 404', async () => {
		const del = await SELF.fetch(`http://localhost${BOB_PATH}evt-3.ics`, {
			method: 'DELETE',
			headers: { Authorization: auth(BOB.username, BOB.password) },
		});
		expect(del.status).toBe(204);
		const gone = await getEvent(BOB, 'evt-3');
		expect(gone.status).toBe(404);
		const again = await SELF.fetch(`http://localhost${BOB_PATH}evt-3.ics`, {
			method: 'DELETE',
			headers: { Authorization: auth(BOB.username, BOB.password) },
		});
		expect(again.status).toBe(404);
	});
});

describe('auth (PBKDF2 + cache bound to stored hash)', () => {
	it('rejects wrong passwords with 401', async () => {
		const resp = await SELF.fetch(`http://localhost${BOB_PATH}evt-1.ics`, {
			headers: { Authorization: auth(BOB.username, 'totally-wrong') },
		});
		expect(resp.status).toBe(401);
	});

	it('rejects requests for another user\'s calendar with 403', async () => {
		const resp = await SELF.fetch(`http://localhost${BOB_PATH}evt-1.ics`, {
			headers: { Authorization: auth(ADMIN.username, ADMIN.password) },
		});
		expect(resp.status).toBe(403);
	});

	it('unauthenticated requests fall back to anonymous and fail the owner check', async () => {
		const resp = await SELF.fetch(`http://localhost${BOB_PATH}evt-1.ics`);
		expect(resp.status).toBe(403);
	});

	it('change-password invalidates the old password immediately', async () => {
		// BOB's current password has been verified many times above (auth cache
		// is warm) — the old credential must still fail right after the change.
		const change = await SELF.fetch('http://localhost/api/change-password', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', Authorization: auth(BOB.username, BOB.password) },
			body: JSON.stringify({ oldPassword: BOB.password, newPassword: 'bob-new-pass-456' }),
		});
		expect(change.status).toBe(200);

		const oldResp = await SELF.fetch(`http://localhost${BOB_PATH}evt-1.ics`, {
			headers: { Authorization: auth(BOB.username, BOB.password) },
		});
		expect(oldResp.status).toBe(401);

		BOB.password = 'bob-new-pass-456';
		const newResp = await getEvent(BOB, 'evt-1');
		expect(newResp.status).toBe(200);
	});
});

describe('getEventsByUids (multiget bulk lookup)', () => {
	it('returns matching events and skips unknown uids', async () => {
		const cal = await env.CALDAV_DB.prepare('SELECT * FROM calendars WHERE path = ?').bind(BOB_PATH).first();
		expect(cal).not.toBeNull();
		const events = await getEventsByUids(env.CALDAV_DB, cal.id, ['evt-1', 'evt-2', 'missing']);
		expect(events.map((e) => e.uid).sort()).toEqual(['evt-1', 'evt-2']);
	});

	it('handles more uids than one D1 query can bind (chunking)', async () => {
		const cal = await env.CALDAV_DB.prepare('SELECT * FROM calendars WHERE path = ?').bind(BOB_PATH).first();
		const uids = [];
		const stmts = [];
		for (let i = 0; i < 250; i++) {
			const uid = `bulk-${i}`;
			uids.push(uid);
			stmts.push(
				env.CALDAV_DB.prepare(
					'INSERT INTO events (calendar_id, uid, ics_data, dtstart, dtend) VALUES (?, ?, ?, ?, ?)'
				).bind(cal.id, uid, makeIcs(uid, `Bulk ${i}`, '20261215T000000Z', '20261215T010000Z'), '20261215T000000Z', '20261215T010000Z')
			);
		}
		await env.CALDAV_DB.batch(stmts);
		const events = await getEventsByUids(env.CALDAV_DB, cal.id, uids);
		expect(events.length).toBe(250);
	});
});
