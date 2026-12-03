CREATE TABLE IF NOT EXISTS public.integrated_result_evidence (
  stock_id uuid NOT NULL REFERENCES public.stocks(id) ON DELETE CASCADE,
  period_end date NOT NULL,
  source_url text NOT NULL,
  content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
  published_at timestamptz NOT NULL,
  first_verified_at timestamptz NOT NULL DEFAULT now(),
  statement jsonb NOT NULL,
  PRIMARY KEY (stock_id, source_url, content_sha256)
);

CREATE INDEX IF NOT EXISTS integrated_result_evidence_period_idx
  ON public.integrated_result_evidence (stock_id, period_end DESC, published_at DESC);

ALTER TABLE public.integrated_result_evidence ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.integrated_result_evidence FROM PUBLIC, anon, authenticated;
