-- STAGE 0 STUB. Never applied anywhere except the simulated D1 of the tests.
-- Exactly the `settings` table of docs/seed-registry-architecture.md section 5, so the settings reader and the
-- migration harness can be tested. Stage 1 owns the schema: it may rewrite, renumber or replace this file in
-- place (nothing has ever been deployed), and adds all the other tables of section 5.
CREATE TABLE settings (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  value TEXT NOT NULL,        -- JSON
  updated_by TEXT,
  updated_at INTEGER NOT NULL -- Unix seconds, UTC
);
