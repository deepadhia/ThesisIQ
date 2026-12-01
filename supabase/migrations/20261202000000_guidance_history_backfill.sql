-- Migration: guidance history backfill (additive; nothing existing is altered)
-- Two years of each tracked share's calls, investor presentations and results statements are read once, resumably:
--   guidance_history_documents : one row per exchange filing read by the backfill: what it is, whether it was read completely,
--                                the exact-quote-validated forward claims (calls/decks) or the deterministic statement figures
--                                (results). Unreviewed: these are candidate evidence, never a reviewed promise or an alert.
--   guidance_backfill_jobs     : one row per tracked share: whether its 2-year filings have been ingested and read. A share added
--                                later gets a PENDING row from the nightly job, so onboarding needs no manual step.
-- No Telegram message is ever sent from this data. Rollback: DROP TABLE guidance_history_documents, guidance_backfill_jobs.

CREATE TABLE IF NOT EXISTS guidance_history_documents (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  stock_id UUID NOT NULL REFERENCES stocks(id) ON DELETE CASCADE,
  ticker TEXT NOT NULL,
  announcement_id UUID NOT NULL REFERENCES corporate_announcements(id) ON DELETE CASCADE,
  doc_kind TEXT NOT NULL CHECK (doc_kind IN ('CALL', 'DECK', 'RESULTS')),
  filing_date TIMESTAMPTZ,
  title TEXT,
  source_url TEXT,
  text_sha256 TEXT,
  text_chars INTEGER,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING', 'COMPLETE', 'INCOMPLETE', 'SKIPPED', 'UNREADABLE', 'DUPLICATE', 'NO_STATEMENT', 'FAILED')),
  skip_reason TEXT,
  claims JSONB NOT NULL DEFAULT '[]'::jsonb,
  accepted_count INTEGER NOT NULL DEFAULT 0,
  rejected_count INTEGER NOT NULL DEFAULT 0,
  statement JSONB,
  extractor_version TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  next_attempt_at TIMESTAMPTZ,
  processed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (announcement_id, doc_kind)
);

CREATE INDEX IF NOT EXISTS idx_guidance_history_documents_ticker ON guidance_history_documents (ticker, filing_date);
CREATE INDEX IF NOT EXISTS idx_guidance_history_documents_status ON guidance_history_documents (status, next_attempt_at);

CREATE TABLE IF NOT EXISTS guidance_backfill_jobs (
  stock_id UUID PRIMARY KEY REFERENCES stocks(id) ON DELETE CASCADE,
  ticker TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'INGESTING', 'READING', 'COMPLETE')),
  window_days INTEGER NOT NULL DEFAULT 730,
  filings_ingested_at TIMESTAMPTZ,
  documents_total INTEGER NOT NULL DEFAULT 0,
  documents_done INTEGER NOT NULL DEFAULT 0,
  last_run_at TIMESTAMPTZ,
  last_error TEXT,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
