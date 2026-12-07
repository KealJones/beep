-- One row per UTC day per visitor (a hash of IP and day), plus who = '*' for the whole demo.
CREATE TABLE IF NOT EXISTS spend (day TEXT NOT NULL, who TEXT NOT NULL, calls INTEGER NOT NULL, cost REAL NOT NULL, PRIMARY KEY (day, who));
