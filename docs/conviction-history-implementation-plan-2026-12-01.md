# Portfolio conviction and management delivery: implementation plan

**Status:** proposed plan, 1 December 2026. No historical replay, review decision, alert, or score change is authorized by this document alone.

## Goal and current baseline

For every tracked share, show what the business has delivered, what management originally promised, whether each due promise was met, what has changed in guidance and strategy, and what the market did after the relevant disclosure. The output must distinguish promising, mixed, concerning, and insufficient-evidence cases with source-linked reasons. It must remain useful when a company gives no numerical guidance or has only one quarter of history. Adding a new stock must require data/configuration only, with no ticker-specific parser or scoring branch.

The 1 December read-only board has **20 tracked shares**, **17 source-matched latest consolidated results**, **8 provisional strong-result screens**, **0 strictly verified result-conviction scores**, and **0 reviewed management-delivery sets**. All 20 delivery cells are `UNKNOWN`. The new ledger has **7 Time Technoplast candidates**, all unreviewed. The board currently exposes 95 extracted target mentions, which are leads, not 95 distinct promises. These counts are a baseline, not acceptance evidence. Source: `reports/thesis_board/management-outlook-board.json`.

Existing building blocks:

- `management_guidance_claims` and `management_guidance_evaluations` are additive, source-linked tables with candidate/review states. The Time pilot import is already applied as seven candidates.
- `management-guidance-discovery.service.js` proposes claims from bounded document chunks; `management-guidance-ledger.service.js` validates exact quotes, source identity, number, scope, date, and comparison. Import and review CLIs are dry-run by default with backups before apply.
- `portfolio-evidence-book.service.js`, `thesis-health-tracker.service.js`, `earnings-reaction-board.service.js`, and `management-outlook-board.service.js` supply current descriptive views. A source-matched legacy result score is explicitly provisional. Its filing ID must match the displayed result.
- The live worker still writes legacy `guidance_outcomes`. The new management-delivery score must never read those old labels as reviewed evidence.

## User-facing record for each share

Store and display the following independently; never collapse an unavailable axis into zero or into a negative verdict:

| Axis | Required display | Source and decision rule |
|---|---|---|
| Result delivery | Latest quarter, four-quarter trend, revenue from operations, owner-attributable PAT, margins/cash flow when comparable, scope and units | Original consolidated statement or XBRL fact with filing ID, page/table coordinates and period; no mixed standalone/total-income/owner-PAT comparison |
| Thesis execution | Each thesis driver, evidence for and against, milestone dates and unresolved questions | Quote/page from result, presentation, call or corporate event; separate management forecast from observed execution |
| Guidance trajectory | Original target, later raised/cut/maintained/withdrawn versions, segment and metric, due date | Source-linked claim chain; revisions never overwrite the original promise |
| Management delivery | Due original promises met/missed/unknown, denominator and coverage | Reviewed original claim paired with a separately filed, reviewed outcome on the same metric, business scope, accounting basis, period and unit |
| New initiatives | New vertical/product/capacity, committed capex, commercialization stage, revenue evidence and next checkpoint | Distinguish plan, capacity built, order won, dispatch, and recognized revenue; do not infer one from another |
| Management confidence/tone | Quoted confidence or caution, specificity, changed language, caveats | Management or issuer speech only; analyst questions and model tone labels are not scored as proof |
| Market response | Event-anchored absolute and benchmark-relative returns, window, timestamps and data freshness | Existing earnings reaction service; a rally is context, never proof that a promise was delivered or that the event caused the move |

The top-line view has **business evidence** (`PROMISING`, `MIXED`, `CONCERNING`, `INSUFFICIENT_EVIDENCE`), **management delivery** (`STRONG`, `MIXED`, `WEAK`, `UNKNOWN` with `met/judged`), **evidence tier**, **last material change**, and **next checkpoint**. Keep the underlying axis values and links visible. A separate combined `HIGH_CONVICTION` label may be earned only after its gates below pass; a company with no scoreable past guide can still be `PROMISING` on verified business execution while management delivery stays `UNKNOWN`. These labels are research priorities, not automatic buy/sell orders.

### Gap found on review (1 December, later): in-year guidance fulfilment

The stages below judge a promise only at its due date (year-end `MET`/`MISSED`). For FY27 guides that is May 2027, so until then the board could not answer the user's actual question: *which companies are fulfilling their current guidance, and which have promising guidance?* The live worker already paces each full-year guide on the half-year/nine-month statement (`guidance-pacing.service.js`, table `guidance_pacing_history`), but (a) the board never showed it and (b) its guides came from the noisy `management_commitments` table (a past result filed as a guide, volume filed as revenue, a scope-less 15% applied to the whole company).

**Stage 4a, implemented locally:** `guidance-fulfilment.service.js` re-paces each share's current full-year guide on its latest year-to-date statement, taking the guide only from a source-linked tier (reviewed ledger claim > ledger candidate > grounded call/deck/press bullet with filing ID and URL), and adds an outlook axis (explicit raised/cut revisions in the last 120 days; best company-wide growth guide for the current or next fiscal year). Verdicts: `FULFILLING_AND_PROMISING`, `FULFILLING`, `PARTLY_FULFILLING`, `PROMISING_NOT_YET_PROVEN`, `AT_RISK`, `NO_TRACKABLE_GUIDANCE`. Legacy pacing rows are shown per share with audit flags and never set the verdict. It is provisional in-year pacing, not a reviewed delivery grade, and does not change the acceptance gates below. Its coverage grows directly with stage 2 discovery and stage 3 review: each reviewed FY claim outranks the bullet tier automatically.

## Implementation stages

### 0. Freeze an auditable baseline and inventory (1-2 working days)

1. Generate a read-only per-share, per-quarter inventory for at least the latest four fiscal quarters: result statement, investor deck, written call, linked child PDF, audio fallback, revisions, extracted text hash, OCR status, verdict, prior alert, and price bars. Anchor by exchange announcement ID, issuer and publication time. Include all 20 current shares and a held-out onboarding cohort from different sectors.
2. Record missing or unreadable sources, `needs_review`, 429 deferrals, duplicate/foreign filings, stale snapshots, and older model scores. Distinguish `SOURCE_MISSING`, `SOURCE_UNREADABLE`, `PARSER_INCOMPLETE`, `NOT_REVIEWED`, and `NO_GUIDANCE_GIVEN`.
3. Snapshot the current board and sample old Telegram messages for side-by-side replay. Do not mutate historical announcements or send messages in this stage.

**Implementation:** add a read-only inventory CLI under `backend/scripts/`, using the same filing identity and source resolution as the production worker; save a manifest and checksums under `reports/` or a reproducible scratch artifact. Extend pipeline-health coverage only for genuinely silent failures found by the audit.

**Exit:** every tracked share has an explicit quarter/source coverage row; every absence has a reason; exact-ID reruns give the same inventory.

### 1. Build a hand-checked, diverse replay corpus (2-3 working days, overlaps stage 0)

Select at least **40 issuer-quarter packages** across at least **12 companies**, spanning results PDFs/XBRL, deck tables, long calls, linked cover PDFs, OCR, raised/cut guidance, conditional statements, and firms with no guidance. Keep at least **two companies entirely held out** from implementation and prompt tuning. Include Time Technoplast composite/PE-pipe targets, INOX/QPOWER/Lumax metric-basis traps, SJS cuts, revised transcripts, and an example where a price rally coexists with a weak result. Annotate:

- Each material claim and important risk with exact quote, source ID, page/offset, speaker, scope, metric, unit, period, modality and original/revision relationship.
- Result facts from the actual statement with period columns, unit conversion and owner-vs-total PAT distinction.
- Expected matched outcome or explicit `UNKNOWN`/`PENDING`/`NOT_SCOREABLE` reason.
- Expected alert priority and a concise explanation of why a share appears promising/mixed/concerning.

Store annotation format and scoring script in repo fixtures. Gold labels must be reviewed against the PDFs by a person; parser output cannot be copied back as ground truth. Keep the held-out set unchanged after the first benchmark run.

**Exit:** reproducible corpus manifest, source hashes, review notes, and a baseline precision/recall and latency report exist before parser or scoring changes.

### 2. Complete source extraction and candidate discovery (3-5 working days)

1. Use the existing NSE/BSE source resolver; follow public child-PDF links in covers. Keep parent and child identities. Prefer original statement/XBRL facts for financial outcomes; compare layout/PDF alternatives on the corpus before replacing any reader.
2. Extend the offline discovery runner across the inventory in bounded, resumable jobs. Persist a per-document/chunk checkpoint and parser/model version. One 429 must defer the affected job with provider `Retry-After`/cooldown; it must not turn the source into a complete empty result or cause all 20 companies to retry together. Cap concurrency and tokens by provider. Reuse successful OCR/text by source hash.
3. Combine model proposals with generic document/table extraction. Preserve page/offset, quote and source hash; reject ambiguous repeated quotes, wrong issuer, wrong speaker, unsupported numbers and wrong metric basis. A partial read stays `INCOMPLETE` and cannot silently become a reviewed claim.
4. Deduplicate repeated deck/call/disclosure mentions into one original claim plus source references. Treat revisions as linked versions. Do not assume recurring volume guidance is revenue guidance or assign a fiscal due date the source does not state.

**Implementation:** extend `management-guidance-discovery.service.js`, the discovery CLI, source provenance and retry/checkpoint storage. Add migrations only if the current tables cannot record source page, extraction run and coverage cleanly; migrations are additive and reversible. Keep discovery separate from the five-minute live alert critical path until latency and accuracy gates pass.

**Exit:** all corpus packages have `COMPLETE` or a visible retry/review reason; no silently empty material document; no ticker-specific production rule; fresh-stock fixture works through the same path.

### 3. Review claims, revisions and due outcomes (4-8 working days, coverage dependent)

1. Import complete candidate sets through the dry-run importer. Review speaker, materiality, exact quote, accounting/business scope, metric, target period and modality. Reject analyst questions, generic market-size forecasts, estimates without a company commitment, and duplicate mentions. Preserve conditional and aspirational claims as context without adding them to the delivery denominator.
2. Build an outcome candidate finder from separately filed results and material operational announcements. For numerical promises, derive comparable observed values from reviewed statement facts where possible. For capacity/order/milestone promises, require explicit completion evidence and the correct stage. Keep `PENDING` until due and `UNKNOWN` if the report omits a comparable outcome; silence is not failure.
3. Review each pair before `MET` or `MISSED`; retain the original guide when a later guide is raised or cut. Make decisions append-only or versioned, with reviewer, timestamp, source hash and reason. A stale source hash invalidates review and sends the pair back to candidate status through audited code.
4. Apply small batches with a dry-run diff, backup, idempotency key and post-apply read-only reconciliation. Never run ad-hoc UPDATE/DELETE. Never send Telegram for historical imports.

**Implementation:** extend the existing candidate/outcome import and review services, `management-guidance-ledger.service.js`, and the evidence-book loader. If review volume is high, build a lightweight local review queue/report before automating any verdict approval.

**Exit:** every due reviewed firm original claim in the sampled cohort has a separately sourced outcome or explicit unresolved reason; no claim is judged from its own filing; reimport/review retries produce no duplicate score.

### 4. Compute calibrated per-share views (3-4 working days)

1. Compute result and thesis-driver trends from the same period and scope. Show adverse evidence even when positive evidence exists. Highlight guidance cuts, target misses, owner-earnings dilution, working-capital deterioration and delayed commercialization as separate risk reasons.
2. Build an evidence coverage vector: quarters available, source types read, reviewed driver assertions, due promise count, unresolved outcomes, latest unassessed filing and data age. A score is suppressed or downgraded to provisional when its source coverage is insufficient.
3. Calibrate labels on the gold corpus; keep weights/thresholds documented in one generic config and version the scoring policy. Avoid a single opaque score as the only output. Price return and the user's cost basis are separate from fundamental and management grades.
4. `HIGH_CONVICTION` requires: current source-verified consolidated result and thesis-driver evidence over at least two quarters; latest material filing assessed; at least two independently sourced positive execution signals; no unresolved material adverse evidence; and, **if claiming management delivery is strong**, at least two due, reviewed original-guide/outcome pairs with known denominator and coverage. A company with no guidance history cannot be called management-proven. A verified cut or missed material target must appear explicitly even if other metrics improve.
5. Explain movement since the prior board: new result, guide raised/cut, target met/missed, milestone, or source correction. Regenerating the same inputs and policy version produces identical labels.

**Implementation:** add a pure `portfolio-conviction` scoring module and regression tests; extend `portfolio-evidence-book` and `management-outlook-board` to display evidence, coverage, reason codes and score version. Do not backfill a new score into `quarterly_snapshots` without a separate reviewed migration plan.

**Exit:** no price-only upgrade; no score from a different filing attached to the latest result; missing evidence yields `INSUFFICIENT_EVIDENCE`/`UNKNOWN`; every label has a drill-down path to original filings and reproducible inputs.

### 5. Reconcile alerts and operate continuously (3-5 working days after offline gates)

1. Generate a Telegram preview for material deltas only: original guidance raised/cut, due promise met/missed, newly evidenced vertical, thesis driver change, or new financial result. Include issuer, period, metric basis, exact claim and outcome sources, what changed, next checkpoint, and uncertainty. Batch routine repeat disclosures onto the board.
2. On new filings, run source extraction with the existing worker retries and budget. Candidate creation may proceed asynchronously; a slow historical ledger match cannot delay the result alert. A `429`, OCR gap, linked-PDF failure, or review need must be visible in pipeline health and retried, not completed as an empty read.
3. Compare old/new alert output in a dry-run exact-ID replay. Fix false positives and silent material misses before enabling this new alert type. Roll out for a small group first, monitor one full result cycle, then expand to all tracked shares. A replay never resends an old Telegram alert automatically.

**Implementation:** add a material-change decision service behind a feature flag; extend worker and pipeline-health tests before changing alert routing. Use the existing one-alert-per-issuer-event, idempotency and allocation-board mechanisms. Preserve `.agents/AGENTS.md` ordered gates after any alert-path edit.

**Exit:** a material new commitment/outcome is sent once or remains in an inspectable retry/review state; duplicate or unchanged content is boarded with a reason; a failed Telegram send remains pending for retry.

## Acceptance criteria and evidence to publish

The acceptance report must include the corpus manifest, exact sample denominator, confusion tables, per-source coverage, run/version IDs, latency distribution and changed alert examples. The following are release gates, not aspirational dashboard numbers:

| Area | Gate |
|---|---|
| Coverage/accounting | 100% of tracked issuer-quarter packages in the chosen four-quarter window have a source, a completed read, or a named retry/review reason. No silent missing result, deck or call. No `COMPLETE` status after a partial chunk/OCR read. |
| Financial facts | On hand-checked consolidated statements: 100% correct issuer, period, scope and units; at least 98% exact values for revenue from operations and owner-attributable PAT where present. Wrong/uncertain values are withheld. Differences from press-release total income/PAT are explicitly labeled. |
| Material guidance | On the held-out corpus, at least 90% recall and 95% precision for **material forward claims**; zero invented numeric targets and zero analyst-question claims graded as management promises. Report misses by source type, including decks and calls. |
| Promise matching | 100% of `MET`/`MISSED` labels have reviewed original and separately filed outcome quotes, matching metric/scope/basis/unit/period and due date. Zero premature milestones, zero overwriting of original guidance, zero denominator credit for conditional/aspirational claims. |
| Ranking | Every share has independent business, management-delivery and market fields plus evidence tier and coverage. No price-only conviction upgrade. A newer unassessed filing blocks a current high-conviction label. At least two held-out new issuers pass without production ticker branches. |
| Alert quality | In the replay corpus: zero silent misses of annotated material guidance cuts or thesis-changing results, zero materially false numeric alerts, zero repeated alert for an unchanged filing. All held/unreadable events expose a reason and retry/review owner. |
| Reliability | Simulated OCR/LLM 429, worker restart, malformed PDF, linked child PDF, duplicate scanner and Telegram outage do not lose a filing or multiply alerts. Jobs resume from checkpoint; repeated import is idempotent; successful parse/OCR is reused by source hash. |
| Performance | Live result-alert latency does not regress against the current scanner/worker baseline. Publish p50/p95 filing-to-alert latency and provider cost on replay; if the new ledger stage cannot fit the budget, keep it asynchronous instead of slowing the result alert. |
| Verification | Failing-first tests for each discovered bug; `npm run lint:backend`, `npm run test:heart`, `npm test`, source hygiene and `git diff --check` pass. Audit a live filing of each source type after controlled deployment. |

The numerical precision/recall gates apply only to material claims in the disclosed hand-checked corpus. They are not a claim that all future filings will be perfect. A missed gate blocks automatic high-conviction and delivery alerts until the cause is corrected and the held-out set passes again.

## Work order, effort and handoff artifacts

| Order | Deliverable | Approximate engineering/review effort |
|---|---|---:|
| 0-1 | Source inventory, gold replay corpus and baseline report | 3-4 working days |
| 2 | Resumable, rate-limited discovery with source coverage | 3-5 working days |
| 3 | Review queue, source-matched outcomes and four-quarter backfill for 20 shares | 4-8 working days, longer if PDFs are missing or scanned |
| 4 | Calibrated per-share board and explanations | 3-4 working days |
| 5 | Alert dry-run, tests, controlled rollout and live monitoring | 3-5 working days |

Stages overlap; a useful reviewed priority-share board can ship earlier. A defensible four-quarter history for all 20 shares is roughly **2-3 weeks** of focused work if official sources are available. Continuous alert integration and broad hardening add about **1-2 weeks**. Record actual source and review throughput after stage 0 and revise this estimate from measured data.

At each stage, update `docs/handoff-2026-12-01-credibility-and-alerts.md` with commands, artifacts, known misses, database writes, test output and next action. Preserve the current uncommitted work. Database mutations use reviewed, dry-run-first, backed-up scripts under `.agents/AGENTS.md`; no historical Telegram resend, deployment, commit or push follows merely from completing this plan.
