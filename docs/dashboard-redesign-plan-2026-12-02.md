# Admin dashboard redesign: plan and acceptance criteria (2 December 2026)

**Status:** plan approved in direction by the user ("display all these important things… redesign everything… robust and proper… too many unnecessary things"). Stage 0 (security lockdown) is DONE; stages 1–6 are open. Read with `docs/handoff-2026-12-01-credibility-and-alerts.md`.

## Why

The backend now produces what matters for allocation decisions: verified results, one alert per filing with a thesis-judged stance, guidance pacing (in-year), a two-year guidance trajectory with corroborated year-end verdicts (does management deliver or only promise), earnings reaction, ownership history and pipeline health. The dashboard shows almost none of it. It was built around the earlier MANUAL workflow (copy a prompt to Gemini, paste the JSON back, Google Drive uploads, prompt editors) and around tables now known to be unreliable (`management_commitments` "promises", the weighted "credibility" score). A 2 Dec read-only survey of `src/` found:

- 7 pages, ~11,300 lines outside `components/ui`; about two-thirds is the legacy manual flow (CopyGeminiPrompt 1,485 lines, ImportGeminiResponse, MasterPromptEditor, InstitutionalPromptsTab, TranscriptsPage, PortfolioAiBriefButton, Drive OAuth/status/upload, FetchFilingsButton, Bulk Master Sync, Reset JSON).
- Legacy-data views presented as facts: PromisesTab, ManagementCredibility, ThesisScore, `lib/signals.ts` (20% "credibility" weight from promises), commitment-count-first sorting on Index and Stocks.
- Dead or unreachable code: MasterFetchButton, StatsCard, `lib/types.ts` (unused); SnapshotsTab (imported, never rendered); DealsTab, ThesisTimeline, QuarterlyMetricsTab, a duplicate PromisesTab (tabs with no trigger).
- Bugs: React Query key collisions (`all-snapshots`, `all-promises`, `xbrl-metrics`, `transcripts-drive-status` mean different data on different pages: Signals can show "???" tickers after Index); `/add-stock` link to a missing route; stale Supabase types forcing `as any`; duplicated hooks.
- Not shown anywhere: guidance pacing/fulfilment, guidance trajectory and delivery record, alerts sent/parked/boarded, earnings reaction, thesis health, pipeline health, backfill progress, AI provider status.
- **Security (fixed in stage 0):** the browser read and WROTE ~20 tables directly with the Supabase publishable key, bypassing the app's login. The DB allowed it: 66 of 68 public tables were readable and writable with that key, including `app_admin_users` (bcrypt hashes) and `system_settings` (scan lease, model registry, quota pauses).

## Principles

1. **One door to data.** The browser talks only to the authenticated backend API (cookie JWT, `requireAuth`). The Supabase client and publishable key are removed from the frontend; the DB grants the public roles nothing.
2. **Show evidence, not scores.** Every figure carries its source filing link, period, scope (consolidated/standalone) and evidence tier. Unreviewed/provisional data is labelled as such. No blended "credibility %" or "thesis score" from legacy tables.
3. **Separate axes.** Business results, guidance fulfilment (in-year), management delivery (year-end, corroborated), outlook (raised/cut), market reaction and thesis status stay separate columns; nothing upgrades another (no price-only upgrade).
4. **Absence is explicit.** "Not read yet", "statement conflict", "single statement", "no guidance found" are shown, never blank or zero.
5. **Admin actions are few, audited, server-side.** Add stock, edit exchange codes / results date / thesis text, retry a failed filing, trigger a scan. No destructive bulk resets from the UI.
6. **Generic.** No ticker-specific UI logic; new shares appear automatically once onboarded.

## Information architecture (new)

| Route | Purpose | Key content |
|---|---|---|
| `/` **Portfolio** | The allocation view | One row per share: latest result (period, revenue/PAT YoY, consolidated, source), thesis status, guidance fulfilment verdict + paced guides, outlook (raised/cut/strong), management delivery (met/judged, corroborated count, conflicts), market since result (D5 excess), attention flag, last material alert. Filters: verdict, attention, holdings vs watchlist. Header strip: pipeline health (see `/system`). |
| `/stocks/:ticker` **Share** | Everything about one share | Tabs: **Summary** (thesis text editor, latest stance + reason, thesis drivers, next checkpoint), **Guidance** (trajectory chains per metric/FY with quotes and links, pacing readings, year-end outcomes with evidence tier, revisions, legacy readings with flags), **Results** (8-quarter statement history, YTD columns, source links, parser/OCR tier), **Filings & alerts** (announcement feed with verdict, alert state sent/parked/boarded/suppressed, digest text, links), **Ownership** (8-quarter promoter/FII/DII with source), **Market** (price history, earnings-reaction windows). |
| `/alerts` **Alerts** | What the system said and why | Chronological alerts with state (sent / parked for retry / boarded / suppressed by gate / failed), ticker, filing, stance, gate reason; board items of the day. |
| `/calendar` **Calendar** | Results and calls ahead | Keep the current month view; add concall dates from intimations. |
| `/system` **System** | Is the pipeline healthy | Scanner last run and lease, pending/failed/needs_review filings (with audited retry), parked alerts, self-audit findings (pipeline-health), guidance backfill progress per share (job status, documents done/total, last error), AI provider status (registry age, billing cooldowns e.g. OpenRouter 402, quota pause), OCR budget. |
| `/stocks` **Universe** | Manage tracked shares | List with category, codes, onboarding/backfill status; Add stock (creates the row; nightly job backfills 2 years automatically); edit codes/results date; archive (soft) instead of delete. |
| `/login` | unchanged | |

**Removed:** `/transcripts` (Gemini import), `/signals` (legacy promises/credibility; its red-flag/dodged-question content moves into Share → Summary from the latest snapshot), CopyGeminiPrompt, ImportGeminiResponse, MasterPromptEditor, InstitutionalPromptsTab, PortfolioAiBriefButton, Drive OAuth/status/upload/ZIP, FetchFilingsButton, MasterFetchButton, Bulk Master Sync, Reset documents/JSON, PromisesTab, ManagementCredibility, ThesisScore, ThesisTimeline, DealsTab (unless deals data is revived), SentimentBadge/ToneBadge, `lib/signals.ts`, export builders, tracking-profile prompt config, the Supabase client. Backend routes used only by them (`/api/gemini/import`, `/api/transcripts/*` Drive/ZIP/reset/super-sync, `/api/auth/drive/*`, `/api/stocks/reset-*`) are removed in the same change. Code remains in git history.

## Backend API (stage 1)

All `GET` under `requireAuth`, read-only, JSON, `Cache-Control: private, max-age=60`. Built on the existing pure services so the dashboard and the reports compute the same thing.

| Endpoint | Source | Notes |
|---|---|---|
| `GET /api/dashboard/portfolio` | `buildPortfolioEvidenceBook`, `buildThesisHealthReport`, `buildPortfolioGuidanceFulfilment`, `buildPortfolioTrajectory`, `loadEarningsReactionBoard` | One payload for `/`; computed once per request (or cached 60 s in-process). |
| `GET /api/dashboard/stocks/:ticker` | same services filtered to one share + statements history + latest verdict | 404 for untracked tickers. |
| `GET /api/dashboard/stocks/:ticker/filings?cursor=` | `corporate_announcements` (no raw text) | Paginated; verdict, alert state, digest text, links. |
| `GET /api/dashboard/alerts?since=&state=` | `corporate_announcements.event_analysis` alert fields | Paginated. |
| `GET /api/dashboard/system` | `gatherHealthSnapshot`, `guidance_backfill_jobs`, `system_settings` (registry age, billing cooldowns, quota pause, scan lease) | Never returns keys or secrets. |
| `GET /api/dashboard/calendar` | `stocks.next_results_date` + concall intimations | |
| `PATCH /api/stocks/:id` | stocks | Whitelisted fields: `investment_thesis`, `bse_scrip_code`, `nse_symbol`, `next_results_date`, `category`. |
| `POST /api/filings/:id/retry` | requeue through the existing retry policy | Audited (who/when), never edits statuses by hand (AGENTS.md rule 1); one filing at a time. |
| `POST /api/stocks` (existing) | onboarding | Creates the backfill job row immediately. |

Response shapes are defined once (JSDoc on the server, zod schemas on the client) and covered by contract tests.

## Frontend architecture (stage 2–4)

- Delete the Supabase client; one typed API client (`src/api/`) with zod validation; namespaced React Query keys (`['dashboard','portfolio']`, `['stock',ticker,'guidance']`); explicit loading / empty / error states; refetch on focus for `/system`.
- Shared primitives: `SourceLink`, `EvidenceTier` (verified / corroborated / single statement / provisional / OCR), `StatusPill` (AHEAD/ON_TRACK/STRETCH/BEHIND/MET/PARTIAL/MISSED/CONFLICT), `PeriodLabel`, `Money` (₹ Cr), `Pct`.
- Keep shadcn/Tailwind; remove unused UI primitives and dependencies after the cut.

## Stages and acceptance

| Stage | Deliverable | Acceptance |
|---|---|---|
| 0 | Security lockdown | DONE 2 Dec: RLS on 68/68 tables, public roles read-only on the 17 tables the current UI reads, no public writes anywhere, default privileges revoked; verified live via REST (admin/settings/guidance tables HTTP 401). Script `backend/scripts/lockdown-public-table-access.js` (backup + rollback in `scratch/security/`). |
| 1 | Dashboard read API | Endpoints above with contract tests; no secret or raw filing text in any response; p95 < 1.5 s for `/portfolio` on 20 shares; lint/heart/full green. |
| 2 | New shell + Portfolio page | Replaces `/`; every cell has a source or an explicit absence; matches `report-management-outlook-board.js` output for the same data (snapshot test). |
| 3 | Share page (5 tabs) + Alerts + System | ELECON shows its FY26 revenue MISSED (corroborated) and the EBITDA-margin conflict; a backfill job with errors shows on `/system`; alert states match DB. |
| 4 | Universe (add/edit/archive) + calendar | Add stock creates a backfill job; edits go through `PATCH`; no client-side DB access remains. |
| 5 | Removal | Legacy pages/components/routes deleted; `grep supabase src/` empty; bundle size reported; then DB grants for public roles set to NONE (lockdown script with an empty read list). |
| 6 | Verify | Browser walkthrough of every page at desktop and mobile width, no console errors; build + tests green; deployed frontend calls the API host over HTTPS. |

## Open decisions (user)

1. **API host:** the Express API runs on "another host" (not Oracle PM2). Which one, and its HTTPS URL for `VITE_API_BASE`? Its CORS origin must be the Vercel URL. If it is not reliably running, host it on the Oracle box behind HTTPS.
2. **Admin password rotation:** `app_admin_users` hashes were publicly readable before stage 0. Rotate with `ADMIN_SEED_PASSWORD=… node backend/seed-admin.js` on the API host, and rotate `JWT_SECRET` there (forces re-login).
3. **Deals (insider/bulk):** revive with a working source or drop (currently unreachable in the UI and fed by a legacy edge function).
