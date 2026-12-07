-- One row per UTC day per visitor (a hash of IP and day), plus who = '*' for the whole demo.
CREATE TABLE IF NOT EXISTS spend (day TEXT NOT NULL, who TEXT NOT NULL, calls INTEGER NOT NULL, cost REAL NOT NULL, PRIMARY KEY (day, who));
-- Feedback from the app's demo card (POST /feedback); who is the same day-and-IP hash, for the per-day limit.
CREATE TABLE IF NOT EXISTS feedback (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, day TEXT NOT NULL, who TEXT NOT NULL, rating TEXT, text TEXT NOT NULL, contact TEXT NOT NULL, used INTEGER NOT NULL, version TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS feedback_day_who ON feedback (day, who);
-- The user messages each visitor sent today (the app's x-demo-turn), so the demo's limit holds when the browser forgets it.
CREATE TABLE IF NOT EXISTS demo_messages (day TEXT NOT NULL, who TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (day, who, id));
