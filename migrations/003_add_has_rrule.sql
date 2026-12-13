-- Recurring events flag (RFC 5545 RRULE/RDATE).
--
-- calendar-query REPORTs with a time-range filter must include recurring
-- master events whose first occurrence starts before the window end;
-- clients expand occurrences locally. The stored flag lets listEvents apply
-- that rule with an indexed lookup instead of LIKE-scanning ics_data.
--
-- Run: npx wrangler d1 execute caldav-db --remote --file=migrations/003_add_has_rrule.sql

ALTER TABLE events ADD COLUMN has_rrule INTEGER NOT NULL DEFAULT 0;

-- One-time backfill of existing rows.
UPDATE events SET has_rrule = 1 WHERE ics_data LIKE '%RRULE:%' OR ics_data LIKE '%RDATE%';
