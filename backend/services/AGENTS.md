# ThesisIQ Service Invariants (Financial Signals, Valuation & Milestones)

Scoped rules for `backend/services/`. Read before changing momentum, valuation, ranking, milestone, or backfill logic.

1. **Strict `(periodEnd, accountingScope)` Alignment — Never `.filter()` Metrics Independently:**
   - Keep a single consistent statement scope (`CONSOLIDATED` preferred when present; never mix `STANDALONE` or unscoped duplicates over scoped rows).
   - Pair revenue, PAT, EBITDA margin, and `patBasis` (`OWNERS` vs `GROUP`) strictly along contiguous chronological quarters ending at the latest period. Never bridge `null` or skipped (`>105d`) quarters into fake slopes, never pull an older PAT forward onto a revenue-only quarter, and never let missing PAT (`null`) satisfy a healthy-profit gate. Detect `patBasis` transitions even across intervening `null` quarters.
2. **Matched-Endpoint Ownership & True Revision Identity:**
   - Compute institutional flows only across shared valid endpoints (`INVALID_TOTAL` / `INVALID_PRIOR_TOTAL` / `STALE` / `NO_HISTORY` are unreliable and cannot pass flow signals). Require **both** FII and DII on the same two filings for `instSpan`, reject invalid dates in period-adjacency checks, and stamp single-quarter cautions with the single-quarter label rather than the multi-quarter span label.
   - Deduplicate guidance revisions across stores and same-cycle echoes using linked old/new claim IDs when available, or otherwise normalized `(direction, metric, scope, fiscalYear, fromBand -> toBand)` plus normalized units and disclosure evidence/cycle window (`<=45d`). Never let uncategorized metrics or mismatched/missing fiscal years collapse unrelated guides, and preserve successive raises (`10->12` followed by `12->15` = 2). Test **both** repeated filings and successive raises at the dashboard/aggregator boundary.
3. **Preserve Numeric Signs, Separate Verified Inputs from Explicit Scenario Parameters:**
   - Never strip `-` or `+` signs when parsing numeric rates or gaps (no `.replace(/[^0-9.]/g, '')` on signed rates). Test negative and zero inputs explicitly.
   - Never fabricate fallbacks (`|| 15`, `|| 20`) when verified market/financial inputs are missing or stale: missing or stale verified inputs must return `INSUFFICIENT_DATA` / `UNAVAILABLE` / `STALE` (explicitly check snapshot `asOf` timestamps). Keep documented scenario parameters (discount rate, terminal growth) explicit as model assumptions rather than silent defaults.
   - Keep **Delivered Growth**, **Management Guidance**, **Market-Implied Growth**, and **Price Reaction** visibly separate — never pick `max(...)` across distinct metrics/horizons or apply fixed P/E cutoffs without expectations context.
4. **Read-Only Replay Gate Before Influencing Rankings or Telegram Alerts:**
   - Any new weakness check, milestone chain, or valuation flag starts display-only and must pass a full-quarter read-only historical replay (auditing unsupported numbers, duplicate counts, scope swaps, and missed critical events) before influencing rankings or live Telegram alerts.
