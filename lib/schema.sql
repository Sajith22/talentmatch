-- Safe to run repeatedly: creates missing tables and upgrades older databases in place.

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  skills TEXT[] NOT NULL,
  expected_years INTEGER NOT NULL
);
-- How expected_years was inferred ('llm' or 'rule'), why, and the outcome of the last matching run.
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS expected_years_method TEXT NOT NULL DEFAULT 'rule';
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS expected_years_reason TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS match_note TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS matched_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS candidates (
  id TEXT PRIMARY KEY,               -- the CV file name, never the name or email
  name TEXT NOT NULL,
  email TEXT,
  phone TEXT,
  designation TEXT,
  company TEXT,
  experience NUMERIC(5,2),           -- years, overlapping roles counted once
  skills TEXT[] NOT NULL,
  raw TEXT NOT NULL,
  history JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS matches (
  job_id TEXT REFERENCES jobs(id) ON DELETE CASCADE,
  candidate_id TEXT REFERENCES candidates(id) ON DELETE CASCADE,
  total_score NUMERIC(5,2) NOT NULL,
  skills_score NUMERIC(4,2) NOT NULL CHECK (skills_score BETWEEN 0 AND 50),
  experience_score NUMERIC(4,2) NOT NULL CHECK (experience_score BETWEEN 0 AND 30),
  designation_score NUMERIC(4,2) NOT NULL CHECK (designation_score BETWEEN 0 AND 20),
  matched TEXT[] NOT NULL,
  missing TEXT[] NOT NULL,
  reason TEXT NOT NULL,
  PRIMARY KEY (job_id, candidate_id),
  CHECK (total_score = skills_score + experience_score + designation_score)
);
ALTER TABLE matches ADD COLUMN IF NOT EXISTS rank INTEGER;
-- 'agent': shortlisted and scored by the LLM agent; 'baseline': scored by rules only.
ALTER TABLE matches ADD COLUMN IF NOT EXISTS stage TEXT NOT NULL DEFAULT 'baseline';
ALTER TABLE matches ADD COLUMN IF NOT EXISTS shortlist_score NUMERIC(6,3);
ALTER TABLE matches ADD COLUMN IF NOT EXISTS designation_label TEXT;
ALTER TABLE matches ADD COLUMN IF NOT EXISTS evidence JSONB NOT NULL DEFAULT '{}';      -- skill -> CV quote
ALTER TABLE matches ADD COLUMN IF NOT EXISTS unverified TEXT[] NOT NULL DEFAULT '{}';    -- claimed by the LLM, quote not found
ALTER TABLE matches ADD COLUMN IF NOT EXISTS baseline_total NUMERIC(5,2);
ALTER TABLE matches ADD COLUMN IF NOT EXISTS baseline_rank INTEGER;
ALTER TABLE matches DROP COLUMN IF EXISTS skills_method;
ALTER TABLE matches DROP COLUMN IF EXISTS experience_method;
ALTER TABLE matches DROP COLUMN IF EXISTS designation_method;

CREATE INDEX IF NOT EXISTS matches_job_rank ON matches(job_id, rank);
CREATE INDEX IF NOT EXISTS matches_candidate ON matches(candidate_id, total_score DESC);

-- Cache of validated LLM judgments, keyed by a hash of prompt version, model and input.
CREATE TABLE IF NOT EXISTS llm_outputs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                -- 'expected_years' or 'match'
  job_id TEXT,
  input_hash TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  output_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS llm_outputs_lookup ON llm_outputs(kind, input_hash);
