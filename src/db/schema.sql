PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS snapshot (
  id            INTEGER PRIMARY KEY,
  taken_at      INTEGER,
  ingested_at   INTEGER NOT NULL,
  source        TEXT NOT NULL,
  sha256        TEXT NOT NULL UNIQUE,
  archive_path  TEXT,
  owner         TEXT,
  manifest_json TEXT
);

CREATE TABLE IF NOT EXISTS account (
  id           INTEGER PRIMARY KEY,
  username     TEXT NOT NULL UNIQUE,
  -- Instagram derives a DM thread's folder name from the display name, not the
  -- username, so without this 85% of threads cannot be joined to the graph.
  display_name TEXT,
  -- Instagram's own numeric id. The export never includes it, so identity had
  -- to be inferred from usernames and a rename looked like churn. Where this is
  -- known, identity is exact.
  instagram_id TEXT,
  first_seen  INTEGER,
  last_seen   INTEGER,
  merged_into INTEGER REFERENCES account(id)
);

CREATE TABLE IF NOT EXISTS follow_edge (
  snapshot_id INTEGER NOT NULL REFERENCES snapshot(id) ON DELETE CASCADE,
  account_id  INTEGER NOT NULL REFERENCES account(id),
  direction   TEXT NOT NULL CHECK (direction IN ('follows_me','i_follow')),
  since       INTEGER,
  PRIMARY KEY (snapshot_id, account_id, direction)
);

CREATE TABLE IF NOT EXISTS graph_event (
  id          INTEGER PRIMARY KEY,
  account_id  INTEGER NOT NULL REFERENCES account(id),
  kind        TEXT NOT NULL,
  snapshot_id INTEGER NOT NULL REFERENCES snapshot(id) ON DELETE CASCADE,
  occurred_at INTEGER,
  confidence  REAL NOT NULL DEFAULT 1.0
);

CREATE TABLE IF NOT EXISTS interaction (
  id          INTEGER PRIMARY KEY,
  account_id  INTEGER NOT NULL REFERENCES account(id),
  kind        TEXT NOT NULL,
  direction   TEXT NOT NULL CHECK (direction IN ('out','in')),
  occurred_at INTEGER,
  permalink   TEXT,
  text        TEXT,
  -- Which DM thread a message came from. The export names threads by display
  -- name, and two people can share one, so without this the messages of two
  -- different Sophies are indistinguishable once attributed.
  thread_id   TEXT,
  dedupe_key  TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS impression (
  id          INTEGER PRIMARY KEY,
  account_id  INTEGER NOT NULL REFERENCES account(id),
  kind        TEXT NOT NULL,
  occurred_at INTEGER,
  dedupe_key  TEXT NOT NULL UNIQUE
);

-- Things I did that the export no longer attributes to anyone. Meta's newer
-- format records a liked post only as /p/<shortcode> with no author, so 33k
-- likes cannot reach the interaction table — but their timestamps still drive
-- the activity heatmap and volume-over-time.
CREATE TABLE IF NOT EXISTS activity (
  id          INTEGER PRIMARY KEY,
  kind        TEXT NOT NULL,
  occurred_at INTEGER,
  permalink   TEXT,
  dedupe_key  TEXT NOT NULL UNIQUE
);

-- DM threads seen in an export. The folder is named
-- <normalised display name>_<thread id>; instagrapi's direct_threads() reports
-- the same thread id alongside the real username, so the two join exactly and
-- no display-name guessing is needed.
CREATE TABLE IF NOT EXISTS dm_thread (
  thread_id   TEXT PRIMARY KEY,
  folder_name TEXT,
  placeholder TEXT,
  account_id  INTEGER REFERENCES account(id)
);

CREATE TABLE IF NOT EXISTS list_membership (
  snapshot_id INTEGER NOT NULL REFERENCES snapshot(id) ON DELETE CASCADE,
  account_id  INTEGER NOT NULL REFERENCES account(id),
  list        TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, account_id, list)
);

CREATE TABLE IF NOT EXISTS my_post (
  id         INTEGER PRIMARY KEY,
  posted_at  INTEGER,
  caption    TEXT,
  media_type TEXT,
  permalink  TEXT,
  -- Not in the export at any tier; only obtainable alongside the liker lists.
  like_count INTEGER,
  dedupe_key TEXT NOT NULL UNIQUE
);


CREATE TABLE IF NOT EXISTS topic (
  snapshot_id INTEGER NOT NULL REFERENCES snapshot(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,
  value       TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, kind, value)
);

CREATE TABLE IF NOT EXISTS search_event (
  id          INTEGER PRIMARY KEY,
  term        TEXT NOT NULL,
  occurred_at INTEGER,
  dedupe_key  TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS inbound_capture (
  id          INTEGER PRIMARY KEY,
  captured_at INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  permalink   TEXT,
  -- 0 when the list was not scrolled to the end: the people it names really
  -- did engage, but the ones it omits prove nothing.
  complete    INTEGER NOT NULL DEFAULT 1,
  expected    INTEGER,
  raw_json    TEXT NOT NULL,
  -- Set for API pulls, which are re-run against the same posts routinely.
  -- Left NULL by the bookmarklet: two scrolls of the same list days apart are
  -- genuinely two captures. SQLite allows many NULLs in a UNIQUE column.
  dedupe_key  TEXT
);

-- Whether a person who stopped following you still has an account: looked up
-- by the follower pull, the same answer instagram.com/<username> gives. An
-- unfollow and a deactivated or deleted account are otherwise identical.
CREATE TABLE IF NOT EXISTS account_check (
  account_id       INTEGER PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE,
  status           TEXT NOT NULL CHECK (status IN ('exists', 'gone')),
  current_username TEXT,
  checked_at       INTEGER NOT NULL
);

-- Exports refused as a collapsed follower list (Meta's scheduled transfers,
-- which hold only what changed). Without a record the sweep re-read each one
-- every hour, and its few followers were the newest snapshot while it did.
CREATE TABLE IF NOT EXISTS refused_export (
  sha256       TEXT PRIMARY KEY,
  archive_path TEXT,
  refused_at   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_edge_snap  ON follow_edge(snapshot_id, direction);
-- The primary key leads with snapshot_id, so "is this account in the graph at
-- all?" could not use it and scanned the table once per DM thread: 0.9s of the
-- status call, on every dashboard load.
CREATE INDEX IF NOT EXISTS ix_edge_acct  ON follow_edge(account_id);
CREATE INDEX IF NOT EXISTS ix_inter_acct ON interaction(account_id, kind);
CREATE INDEX IF NOT EXISTS ix_inter_time ON interaction(occurred_at);
-- Ghost detection scans every inbound interaction to build the set of people
-- who have ever engaged; without this it is a full table scan of 109k rows.
CREATE INDEX IF NOT EXISTS ix_inter_dir  ON interaction(direction, account_id);
CREATE INDEX IF NOT EXISTS ix_impr_acct  ON impression(account_id);
CREATE INDEX IF NOT EXISTS ix_event_acct ON graph_event(account_id, kind);
CREATE INDEX IF NOT EXISTS ix_activity_time ON activity(occurred_at);
