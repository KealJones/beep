CREATE TABLE IF NOT EXISTS events (
  received INTEGER NOT NULL,  -- ms since epoch, when the worker got it
  event TEXT NOT NULL,        -- tool, job, turn, turn_failed, exception, tab_died
  data TEXT NOT NULL          -- the event as the browser sent it (JSON)
);
CREATE INDEX IF NOT EXISTS events_by_kind ON events (event, received);
