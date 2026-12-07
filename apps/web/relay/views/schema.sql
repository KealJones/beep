-- One row per page view; who is a hash of IP, browser and day, for counting visitors without keeping IPs.
CREATE TABLE IF NOT EXISTS views (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, day TEXT NOT NULL, site TEXT NOT NULL, path TEXT NOT NULL, referrer TEXT NOT NULL, who TEXT NOT NULL, country TEXT NOT NULL, region TEXT NOT NULL, city TEXT NOT NULL, org TEXT NOT NULL, asn INTEGER, device TEXT NOT NULL, browser TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS views_site_day ON views (site, day);
CREATE INDEX IF NOT EXISTS views_day_who ON views (day, who);
