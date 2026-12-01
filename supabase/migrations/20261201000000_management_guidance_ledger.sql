-- Source-linked, append-only management guidance and outcome evidence.
-- Legacy management_commitments/guidance_outcomes are deliberately not copied: they lack issuer-document identity.
CREATE TABLE IF NOT EXISTS management_guidance_claims (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  stock_id UUID NOT NULL REFERENCES stocks(id),
  ticker TEXT NOT NULL,
  source_announcement_id UUID NOT NULL REFERENCES corporate_announcements(id),
  source_text_sha256 TEXT NOT NULL CHECK (source_text_sha256 ~ '^[0-9a-f]{64}$'),
  source_url TEXT NOT NULL,
  source_quote TEXT NOT NULL CHECK (length(source_quote) >= 12),
  source_offset INT NOT NULL CHECK (source_offset >= 0),
  speaker_role TEXT NOT NULL CHECK (speaker_role IN ('MANAGEMENT','ISSUER','UNKNOWN')),
  metric_key TEXT NOT NULL,
  business_scope TEXT NOT NULL,
  accounting_scope TEXT NOT NULL CHECK (accounting_scope IN ('CONSOLIDATED','STANDALONE','SEGMENT','UNRESOLVED')),
  target_period TEXT NOT NULL,
  target_period_end DATE,
  unit TEXT NOT NULL,
  target_low NUMERIC,
  target_high NUMERIC,
  comparison TEXT NOT NULL CHECK (comparison IN ('AT_LEAST','AT_MOST','RANGE','MILESTONE')),
  modality TEXT NOT NULL CHECK (modality IN ('FIRM','CONDITIONAL','ASPIRATIONAL')),
  review_status TEXT NOT NULL DEFAULT 'CANDIDATE' CHECK (review_status IN ('CANDIDATE','REVIEWED','REJECTED')),
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  supersedes_claim_id UUID REFERENCES management_guidance_claims(id),
  claim_identity_sha256 TEXT NOT NULL UNIQUE CHECK (claim_identity_sha256 ~ '^[0-9a-f]{64}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((comparison = 'MILESTONE') OR (comparison = 'AT_LEAST' AND target_low IS NOT NULL) OR (comparison = 'AT_MOST' AND target_high IS NOT NULL) OR (comparison = 'RANGE' AND target_low IS NOT NULL AND target_high IS NOT NULL)),
  CHECK (target_low IS NULL OR target_high IS NULL OR target_low <= target_high),
  CHECK (review_status <> 'REVIEWED' OR (nullif(trim(reviewed_by), '') IS NOT NULL AND reviewed_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_guidance_claims_stock_period ON management_guidance_claims(stock_id, target_period_end, created_at);
CREATE INDEX IF NOT EXISTS idx_guidance_claims_source ON management_guidance_claims(source_announcement_id);

CREATE TABLE IF NOT EXISTS management_guidance_evaluations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id UUID NOT NULL REFERENCES management_guidance_claims(id),
  outcome_announcement_id UUID NOT NULL REFERENCES corporate_announcements(id),
  outcome_source_url TEXT NOT NULL,
  outcome_text_sha256 TEXT NOT NULL CHECK (outcome_text_sha256 ~ '^[0-9a-f]{64}$'),
  outcome_quote TEXT NOT NULL CHECK (length(outcome_quote) >= 20),
  outcome_offset INT NOT NULL CHECK (outcome_offset >= 0),
  metric_key TEXT NOT NULL,
  business_scope TEXT NOT NULL,
  accounting_scope TEXT NOT NULL,
  target_period TEXT NOT NULL,
  period_end DATE NOT NULL,
  unit TEXT NOT NULL,
  observed_value NUMERIC,
  verdict TEXT NOT NULL CHECK (verdict IN ('MET','MISSED','PENDING','UNKNOWN','NOT_SCOREABLE')),
  reason TEXT NOT NULL,
  review_status TEXT NOT NULL DEFAULT 'CANDIDATE' CHECK (review_status IN ('CANDIDATE','REVIEWED','REJECTED')),
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (review_status <> 'REVIEWED' OR (nullif(trim(reviewed_by), '') IS NOT NULL AND reviewed_at IS NOT NULL)),
  UNIQUE (claim_id, outcome_announcement_id, outcome_text_sha256)
);
CREATE INDEX IF NOT EXISTS idx_guidance_evaluations_claim ON management_guidance_evaluations(claim_id, created_at);

ALTER TABLE management_guidance_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE management_guidance_evaluations ENABLE ROW LEVEL SECURITY;
