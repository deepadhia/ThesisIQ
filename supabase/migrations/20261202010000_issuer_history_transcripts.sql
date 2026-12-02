-- Issuer transcripts have their own identity and availability date. They are evidence,
-- not exchange filings, and do not update backfill counts or trigger alerts.
CREATE TABLE IF NOT EXISTS public.issuer_history_transcripts (
  stock_id UUID NOT NULL REFERENCES public.stocks(id) ON DELETE CASCADE,
  fiscal_year INTEGER NOT NULL CHECK (fiscal_year BETWEEN 2000 AND 2099),
  fiscal_quarter INTEGER NOT NULL CHECK (fiscal_quarter BETWEEN 1 AND 4),
  call_date DATE NOT NULL,
  archive_url TEXT NOT NULL CHECK (archive_url LIKE 'https://%'),
  source_url TEXT NOT NULL CHECK (source_url LIKE 'https://%'),
  pdf_sha256 TEXT NOT NULL CHECK (pdf_sha256 ~ '^[0-9a-f]{64}$'),
  text_sha256 TEXT NOT NULL CHECK (text_sha256 ~ '^[0-9a-f]{64}$'),
  pages INTEGER NOT NULL CHECK (pages BETWEEN 2 AND 100),
  first_verified_at TIMESTAMPTZ NOT NULL,
  first_published_at TIMESTAMPTZ,
  PRIMARY KEY (stock_id, fiscal_year, fiscal_quarter, pdf_sha256),
  CHECK (first_published_at IS NULL OR first_published_at <= first_verified_at)
);

ALTER TABLE public.issuer_history_transcripts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.issuer_history_transcripts FROM PUBLIC, anon, authenticated;
