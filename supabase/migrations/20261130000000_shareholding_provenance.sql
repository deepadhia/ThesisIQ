-- Keep a reproducible source for new secondary shareholding imports.
ALTER TABLE public.shareholding
  ADD COLUMN IF NOT EXISTS source_url TEXT,
  ADD COLUMN IF NOT EXISTS source_sha256 TEXT,
  ADD COLUMN IF NOT EXISTS fetched_at TIMESTAMPTZ;
