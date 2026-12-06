-- Migration: durable onboarding progress tracking per stage on guidance_backfill_jobs (additive only)
-- Tracks 8Q XBRL results, price history, Reg 31 ownership, 2-year filing reads, and /review candidate sync.
-- Provisional thesis status is derived deterministically from stocks.investment_thesis + repo thesis contracts.

ALTER TABLE guidance_backfill_jobs
  ADD COLUMN IF NOT EXISTS xbrl_synced_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS xbrl_quarters INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS price_synced_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ownership_synced_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS ownership_quarters INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS candidates_synced_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS candidates_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS stages JSONB NOT NULL DEFAULT '{}'::jsonb;
