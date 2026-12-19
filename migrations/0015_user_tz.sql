-- 0015: cached user timezones for the Christmas scheduler.
-- users.info is looked up once per recipient (and refreshed daily), so the
-- cron does not spend its 50-subrequest budget on timezone lookups in the
-- minutes before midnight. The worker also creates this table on demand.

CREATE TABLE IF NOT EXISTS user_tz (
  user_id TEXT PRIMARY KEY,
  tz      TEXT NOT NULL,
  at      TEXT NOT NULL
);
