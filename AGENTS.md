# ThesisIQ agent rules

The complete, authoritative rules live in [`.agents/AGENTS.md`](.agents/AGENTS.md) — read it fully before changing
anything under `backend/`. Scoped invariants also live in [`backend/services/AGENTS.md`](backend/services/AGENTS.md)
(financial signals, valuation & milestones) and [`backend/controllers/AGENTS.md`](backend/controllers/AGENTS.md)
(atomic onboarding & HTTP routes).

## Critical Financial, Ranking & Onboarding Invariants (Always Active)
1. **Strict `(periodEnd, accountingScope)` Pairing:** Keep a single consistent statement scope (`CONSOLIDATED` preferred); pair revenue, PAT, EBITDA margin, and `patBasis` strictly along contiguous chronological quarters ending at the latest period. Never bridge `null` or skipped (`>105d`) quarters, never pull an older PAT forward, and never let `pat === null` pass a healthy-profit gate.
2. **Matched Ownership & True Revision Identity:** Require valid comparable periods (`INVALID_TOTAL`/`INVALID_PRIOR_TOTAL`/`STALE`/`NO_HISTORY` are stale) and require both FII and DII on the same two endpoints for `FII+DII`. Deduplicate guidance revisions across stores and same-cycle echoes using linked claim IDs or normalized `(direction, metric, scope, fy, fromBand->toBand)` + disclosure evidence/window — keeping successive raises (`10->12` & `12->15`) separate and testing both repeated filings and successive raises.
3. **Sign-Preserving Parsing & Honest Missing Data:** Never strip `-` or `+` signs (`parseSignedRate`, never `.replace(/[^0-9.]/g, '')` on rates/gaps). Never invent `|| 15` / `|| 20` defaults when verified inputs are missing or stale (`valuation.asOf` checked): return `INSUFFICIENT_DATA`/`STALE`, kept separate from explicit model parameters (discount rate, terminal growth). Keep Delivered Growth, Guidance, Market-Implied Growth, and Price Reaction separate.
4. **Atomic Stock Persistence + Async Backfill:** Never run multi-service network fetches synchronously inside `POST /api/stocks`; persist the stock row and enqueue `guidance_backfill_jobs` in the **same SQL transaction**, running backfill & `/review` candidate sync silently on Oracle with UI progress and provisional labels.
5. **Replay Gate & Independent Review:** Keep heuristic weakness/milestone signals display-only until verified against a full-quarter read-only replay (auditing unsupported numbers, duplicate counts, scope swaps, and missed critical events) and reviewed by a fresh-context subagent (`INDEPENDENT_REVIEW_PROMPT.md`).

Part 2 of `.agents/AGENTS.md` (sections 8–15) covers the alert pipeline: mandatory checks
(`npm run lint:backend`, `npm run test:heart`, `npm test`), the hard invariants, a debugging playbook for
"I did not get an alert", and the thesis-data rules.
