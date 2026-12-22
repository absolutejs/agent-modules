CREATE SCHEMA IF NOT EXISTS agent_discovery;
CREATE TABLE IF NOT EXISTS agent_discovery.agents (
  id text PRIMARY KEY,
  document jsonb NOT NULL,
  verified boolean NOT NULL,
  search_text text NOT NULL,
  first_seen_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS agents_search_idx ON agent_discovery.agents USING gin (to_tsvector('simple', search_text));
CREATE INDEX IF NOT EXISTS agents_verified_updated_idx ON agent_discovery.agents (verified, updated_at DESC);