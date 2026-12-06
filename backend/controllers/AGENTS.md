# ThesisIQ Controller & Onboarding Rules

Scoped rules for `backend/controllers/` and `backend/routes/`.

1. **Atomic Stock Persistence + Durable Backfill Enqueueing (`POST /api/stocks`):**
   - Never run external upstream network fetches (X/Screener/NSE/BSE/PDF downloads/LLM extraction) inside synchronous HTTP request handlers (`createStockHandler` or sibling stock-mutation routes).
   - Persist the stock row and enqueue its durable `guidance_backfill_jobs` row inside the **same SQL transaction** (`BEGIN ... COMMIT`), returning immediately with visible onboarding/job state.
   - Multi-step backfills (8Q XBRL, price history, Reg 31 XBRL SHP, 2y PDF reading, guidance candidate sync to `/review`) run asynchronously, idempotently, and silently on Telegram inside the background worker, exposing per-stage progress and provisional status in the dashboard.
2. **Response Integrity:**
   - Return server-computed validation and freshness fields consistently; never fabricate missing market or valuation inputs in API responses.
