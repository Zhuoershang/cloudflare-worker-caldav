// D1 database access layer for CalDAV operations

// Matches SQLite's datetime('now') format: 'YYYY-MM-DD HH:MM:SS' (UTC, second
// precision). Stored `updated` values double as ETags, so this is bound
// explicitly instead of relying on the SQL default — the exact same string is
// returned to clients as the ETag of a fresh PUT, keeping ETags consistent
// across PUT / GET / REPORT.
function nowSql() {
	return new Date().toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
}

// D1 allows at most 100 bound parameters per query; one slot is used by calendar_id.
const IN_CHUNK_SIZE = 99;

export async function getCalendar(db, path) {
	const result = await db.prepare('SELECT * FROM calendars WHERE path = ?').bind(path).first();
	return result || null;
}

export async function listCalendars(db, owner) {
	const result = await db.prepare('SELECT * FROM calendars WHERE owner = ?').bind(owner).all();
	return result.results;
}

export async function createCalendar(db, owner, path, name, description, color) {
	await db.prepare(
		`INSERT INTO calendars (owner, path, name, description, color, updated)
		 VALUES (?, ?, ?, ?, ?, datetime('now'))`
	).bind(owner, path, name, description || '', color || '#3366CC').run();
	return getCalendar(db, path);
}

export async function deleteCalendar(db, path) {
	await db.prepare('DELETE FROM calendars WHERE path = ?').bind(path).run();
}

// Fetch a single event by calendar path + uid (one joined query).
export async function getEvent(db, calendarPath, uid) {
	const result = await db.prepare(
		`SELECT e.* FROM events e JOIN calendars c ON e.calendar_id = c.id
		 WHERE c.path = ? AND e.uid = ?`
	).bind(calendarPath, uid).first();
	return result || null;
}

// Bulk fetch events by uid for calendar-multiget REPORTs, replacing the old
// per-href getEvent loop (2 D1 round trips per event, which exhausted the
// 50-subrequest-per-invocation Free plan budget beyond ~24 events).
// UIDs are chunked to respect D1's bound-parameter limit.
export async function getEventsByUids(db, calendarId, uids) {
	const events = [];
	for (let i = 0; i < uids.length; i += IN_CHUNK_SIZE) {
		const chunk = uids.slice(i, i + IN_CHUNK_SIZE);
		const placeholders = chunk.map(() => '?').join(',');
		const result = await db.prepare(
			`SELECT * FROM events WHERE calendar_id = ? AND uid IN (${placeholders})`
		).bind(calendarId, ...chunk).all();
		events.push(...result.results);
	}
	return events;
}

export async function listEvents(db, calendarPath, start, end) {
	let result;
	if (start && end) {
		// Time-range query. Recurring events (RRULE/RDATE) only have their
		// first occurrence as dtstart, so include their master record whenever
		// it starts before the window end — clients expand occurrences.
		result = await db.prepare(
			`SELECT e.* FROM events e JOIN calendars c ON e.calendar_id = c.id
			 WHERE c.path = ? AND (e.dtstart < ? AND e.dtend > ? OR (e.has_rrule = 1 AND e.dtstart < ?))
			 ORDER BY e.dtstart`
		).bind(calendarPath, end, start, end).all();
	} else {
		result = await db.prepare(
			`SELECT e.* FROM events e JOIN calendars c ON e.calendar_id = c.id
			 WHERE c.path = ? ORDER BY e.dtstart`
		).bind(calendarPath).all();
	}
	return result.results;
}

// Atomically insert or update an event and bump the calendar ctag in a single
// db.batch() call (one D1 round trip / subrequest, executed as one
// transaction). The single INSERT ... ON CONFLICT statement also removes the
// read-then-write race the old SELECT + INSERT/UPDATE pair had.
// Returns the `updated` timestamp that was stored, for the response ETag.
export async function upsertEvent(db, calendarId, uid, icsData, dtstart, dtend, hasRrule = 0) {
	const now = nowSql();
	await db.batch([
		db.prepare(
			`INSERT INTO events (calendar_id, uid, ics_data, dtstart, dtend, updated, has_rrule)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(calendar_id, uid) DO UPDATE SET
			   ics_data = excluded.ics_data,
			   dtstart = excluded.dtstart,
			   dtend = excluded.dtend,
			   updated = excluded.updated,
			   has_rrule = excluded.has_rrule`
		).bind(calendarId, uid, icsData, dtstart, dtend, now, hasRrule ? 1 : 0),
		db.prepare('UPDATE calendars SET updated = ? WHERE id = ?').bind(now, calendarId),
	]);
	return now;
}

// Atomically delete an event and bump the calendar ctag only when the event
// actually existed (the EXISTS subquery runs before the DELETE within the
// same batch transaction).
export async function deleteEvent(db, calendarId, uid) {
	const now = nowSql();
	const results = await db.batch([
		db.prepare(
			`UPDATE calendars SET updated = ?
			 WHERE id = ? AND EXISTS (SELECT 1 FROM events WHERE calendar_id = ? AND uid = ?)`
		).bind(now, calendarId, calendarId, uid),
		db.prepare('DELETE FROM events WHERE calendar_id = ? AND uid = ?').bind(calendarId, uid),
	]);
	return results[1].meta.changes > 0;
}
