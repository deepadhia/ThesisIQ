# ThesisIQ filing pipeline and automation plan

## Goal

For each tracked company, ThesisIQ should show what changed in the business, the guidance management gave and revised, delivery against earlier promises, and the market reaction around the disclosure. A useful alert tells the user what changed, why it matters to the thesis, and which filed passage supports it. A new symbol should use the same workflow as an existing symbol.

The goal is achievable as a low-maintenance system. One-time engineering can eliminate repeated manual queue repairs, mismatched financial comparisons and silent missed processing. Future quarters will bring new document layouts, delayed transcripts, source changes and provider outages. Routine failures should automatically recover or produce a specific, actionable exception. Evidence judgment still needs review when meaning, accounting basis or source identity is ambiguous.

## Baseline on 5 December 2026

| Area | Verified state | Gap |
|---|---|---|
| Deployment | Oracle runs `87c1654`. Smoke check passed with a yt-dlp warning. | The abbreviated-date and acquisition-routing guards are tested locally. The working tree also contains experimental OCR and ledger changes. |
| Current results | All 20 tracked shares have exchange-backed September 2026 results. | Automatically repeat the exchange reconciliation for each new reporting period. |
| Discrete result history | 98 of 160 share-quarters are exchange-backed, 50 have provisional PDF reads, and 12 are gaps. | HBL has five gaps, JSLL and SBCL two each, and Jyoti CNC, Morepen and Shakti Pumps one each. Some old filings use a different reporting frequency or scope. |
| Document processing | All 20 shares have extracted call or presentation evidence. The 13:23 IST audit found nine eligible PDFs after scheduled retries became due. | Eligibility is a queue measure. It excludes some deferred, missing and already adjudicated sources. |
| Guidance and delivery | The latest filing-only queue had 41 financial tracks for 14 shares, nine provisional comparisons, and recent operating leads for 18. Time Technoplast has the only reviewed delivery evidence. | Extraction and reviewed delivery still run as separate workflows. Same-basis matching and source-backed links for clarifications are incomplete. |
| Alerts and context | The NSE/BSE scanner is live. Filed results and some catalysts reach the dashboard and Telegram. | The INOX MoU exposed intake latency. Timing, deduplication and evidence coverage still need a full replay. |

At 13:26 IST, the one-time 13:35 IST Oracle retry was armed and had yet to start. Read its output at `~/.cache/thesisiq/history-after-quota-20261205.log` or inspect `thesisiq-history-retry-20261205.service`. The retry may change document counts after this snapshot.

## Work sequence

### 1. Stabilize production and close historical gaps

1. Record the deployed revision, the retry summary and fresh counts from the all-share dry run. Refresh the eight-quarter matrix independently of the document queue. For each incomplete quarter, keep its strongest source, what it establishes, the exact reason for the gap, and the next recovery route.
2. Verify the isolated abbreviated-date and acquisition-routing patch. The proposed commit is `fix: parse abbreviated result dates and skip acquisition annexures`. Its scope is `backend/services/financial-validator.service.js`, `backend/services/filing-classifier.service.js`, `backend/tests/financial-parser-layouts.test.js`, and `backend/tests/results-outcome-routing.test.js`. The latest focused run was 118 passing tests. The working tree has unrelated changes. Follow `.agents/AGENTS.md` for commit and deployment approval.
3. Recover the 12 quarter gaps in source order. Use the exact-period NSE/BSE filing and check shareholder attribution before publishing owners’ PAT. For HBL, look at the printed associate and minority adjustments. Its December filing shows a ₹217.56 crore interim subtotal before those adjustments and ₹220.60 crore on the later printed line. Treat that distinction as a test case. For the two JSLL FY25 gaps, check the issuer’s reporting frequency and classify quarters with only half-year or standalone evidence explicitly.
4. For the 50 provisional PDF periods, compare same-issuer, same-period, same-scope revenue and profit to the official structured result or an independently reviewed statement. Record verification at the metric level. Evidence for revenue alone can clear revenue while leaving PAT unresolved. Review derived margins and EBITDA on their own basis.

**Acceptance**

- Every one of the 160 cells has an explicit status and a source or a source-recovery disposition. Use statuses such as `EXCHANGE_VERIFIED`, `PDF_CORROBORATED`, `SOURCE_CONFLICT`, `NOT_FILED_ON_THIS_BASIS`, and `SOURCE_MISSING`.
- Each of the 12 pre-pass gaps has either matching discrete consolidated evidence or a documented reason why that evidence is unavailable. Half-year and standalone figures stay outside the consolidated quarter matrix.
- A replay uses the supported import commands, is idempotent, and creates no historical Telegram alerts. Compare counts and sampled rows before and after writes. Once source checks are complete, deployed tests and smoke checks pass.

### 2. Make ingestion and recovery routine

1. Separate exchange polling from OCR and reasoning. Persist announcement ID, issuer, exchange timestamp, source URL and intake status before reading documents. Record which exchanges and symbols were actually polled, and resume unfinished polls from a durable cursor. Give current material filings priority over historical work.
2. Use the exchange XBRL resolver first for financial facts and PDFs for detail or corroboration. Trigger reconciliation after financial results land and sweep missed or revised filings nightly. Verify entity, consolidated versus standalone, reporting duration and exact period, currency and scale, profit attribution and revision. Retain archived facts and their timestamps so later corrections remain auditable.
3. Resolve covers before interpretation. Preserve the cover and child identity, record the reason for failed linking, and retry verified exchange or issuer-linked documents. Distinguish invitations, audio notices, actual transcripts and presentations. For a genuine audio-only call, queue transcription from the filed link when supported. Show an explicit recording or transcript status for sources the system cannot read yet.
4. OCR specific pages with their headers, period columns and units intact. Resume long scans from the existing content-addressed page cache. Rotate partial reads as deployed. Track HTTP 429, provider timeout, lease busy, partial pages and failed numerical validation separately. Use the three Gemini slots with their shared gates and record which slot accepted text. Keep OCR usage bounded so it cannot delay fresh filing intake.
5. Use another model only after a measurable replay. Run Groq or any new provider in read-only comparison mode over difficult real pages. Compare the extracted value, source period, unit and attribution with independently verified exchange or human-reviewed evidence. Astra’s Groq full-table replay returned plausible but incorrect revenue while the short field probe matched. Matching two model outputs alone does not establish source accuracy. Advance only validated facts, and queue failures by reason rather than endlessly attempting the same image.

**Acceptance**

- Replay a cooldown, a worker restart during OCR, a corrupt unit, a board outcome containing target-company financials, a delayed transcript and a broken cover link. The real worker resumes with its cache and preserves verified values. The failed inputs produce visible, actionable reasons.
- New-symbol onboarding uses issuer identity and configuration only. A scheduled run detects that symbol and records latest-quarter coverage without bespoke parser logic.
- Success and failure counters reconcile to actual work. Separate eligible, deferred, waiting on source, completed, and reviewed so the dashboard cannot present an empty queue as complete history.

### 3. Automate the guidance review workflow

1. Build from `guidance_history_documents`, the existing discovery and ledger import services, and `backend/scripts/report-guidance-review-queue.js`. Start from completed filing reads so the same pages are not sent to a model every quarter.
2. Add a normalized calculation basis to promises and outcomes and source-linked relations for original, clarification, revision, reaffirmation, withdrawal and outcome. Identify potential links using issuer, metric, business scope, accounting scope, period, unit and basis. Persist each source passage and parent relationship. A relative revision such as a 5% reduction should store the quoted change and its original reference, with any derived target labeled as derived. Unclear links go to review.
3. Resolve each due target against a separately filed comparable actual. Preserve original-target and latest-target delivery independently. Group revenue, operating revenue, adjusted revenue, volume growth, and segment revenue each need a distinct basis. Keep narrative progress and conditional targets visible without treating them as due firm promises. Require a source-backed review before a new official credibility rating.
4. Add a scheduled report that prioritizes current material guidance changes, due promises with a matching filed actual, and unresolved evidence needing a decision. Reuse the same report in the dashboard and handoff. Track leadership tone and confidence with attributed evidence, prior delivery separately, and milestones for capacity, investments, orders and recognized revenue.

**Acceptance**

| Replay case | Expected behavior |
|---|---|
| Elecon FY26 | Link the ₹2,650 crore opening target, July arbitration clarification, January relative cut and the ~₹2,341 crore adjusted result. Show both shortfalls with their sources. |
| Lumax FY26 and FY27 | Preserve the FY26 revision chain and compare filed full-year actual against the appropriate versions. Keep the FY27 range pending while the year is open. |
| Quality Power and INOX India | Avoid substituting total income for operating revenue or mixing proposals, orders and commissioned capacity. |
| Time Technoplast | Preserve composites, PE pipes, volume ranges, the longer-term revenue path and capacity milestones as distinct records. |
| HBL AGM and held-out issuers | Extract supported management passages from speaker layouts without colons. Keep unrelated notices, historical claims and uncertain time horizons out of scored delivery. |

Keep the existing review semantics for previous records. A migration should be additive, dry-run first, reversible where safe, and verified on a database snapshot before applying. A share without enough reviewed promises should display its own coverage and an unknown delivery record.

### 4. Make alerts and market context actionable

1. Use exchange filings and official documents linked from those filings. Map alerts to material events with evidence, scope and date. Use a source-backed reason for each push, suppression or digest placement. Distinguish a results beat, a guidance cut, a proposed investment and a verified operational milestone. Keep the value of new verticals visible even if reported revenue has yet to start.
2. Measure publication-to-intake, intake-to-processing and eligible-to-send separately. Replay INOX’s filed MoU for detection and correct proposed-investment labeling. Use one alert lifecycle across NSE/BSE duplicates, later versions and the digest. Store delivery status only when the send outcome is known.
3. Use event timestamps and market calendars to calculate 1-, 3- and 5-session price reaction relative to a benchmark. Keep raw timing and returns visible. The thesis view should connect the filing to relevant business evidence and show a separate market reaction. Track promoter, FII and DII holding changes from dated shareholding disclosures with quarter and denominator checks.

**Acceptance**

- Replay a full prior quarter with Telegram sending disabled. Every source-confirmed material event in the reviewed sample gets an attributable draft, visible suppression reason or pending state. Source-unavailable items remain visible. Duplicate filings do not create duplicate draft alerts.
- In a shadow run, test fresh intake, retry after send failure, one-time delivery and a delayed transcript. Agree on timing targets after measuring a live week. A workable starting target is filing pickup within two successful poll cycles when the exchange responds.
- A dashboard reviewer can answer for each share what changed, what supports it, what management promised, what was delivered, how the market reacted, and what evidence remains outstanding.

## Operating model after rollout

| Automated work | Human review |
|---|---|
| Poll exchanges, validate identity, retain versions, queue child files and reconcile new quarters. | Investigate exceptions with source conflicts or periods that remain unavailable after recovery. |
| Retry with bounded provider budgets and preserve completed pages. Audit backlog and alert latency. | Review recurring source failures or changed upstream formats after a specific exception. |
| Propose guidance, revisions, tone and outcomes grounded in filed passages. | Confirm ambiguous calculation bases, revisions and credibility grades. Use a short review queue. |
| Send one evidence-backed alert per material event and refresh the dashboard and price reaction. | Adjust materiality and review edge cases that affect thesis judgment. |

Operate it as an exception queue. It should show the issuer, filing, failing stage, attempted source routes, next retry and whether prior verified data is available. Group repeated temporary failures into one issue. Avoid reprocessing or notifying on stale history simply because a provider returned. Treat an empty exception queue as health evidence only when polling and expected source coverage are confirmed.

## Instructions for the next coding agent

1. Read `.agents/AGENTS.md` and `docs/handoff-2026-12-02-current-state.md`. Check `git status` and Oracle’s revision. Inspect the one-time retry result before assuming the baseline is current. Keep existing uncommitted work intact.
2. Use small changes with an observed real-file regression and a held-out case. Work in order on source recovery, scheduled states, guidance linking and alert acceptance. Reuse the existing evidence services and scoring gates. Each handoff should record changed files, tests, data written, deployment state and exact source gaps.
3. Use read-only audits before historical writes. Run replay without Telegram sends and keep decisions provisional until review. Get the required approval for the exact commit message and file list. Keep experimental Groq OCR, the local report, and ledger changes out of an unrelated parser deployment.
4. Oracle owns scheduled collection and backfill. Render serves the backend API and Vercel serves the dashboard. Verify Oracle smoke on a worker deployment. Verify authenticated API responses and a dashboard sample when API or presentation changes ship. No frontend deploy is needed for a worker-only fix unless the UI contract changes.

## Completion criteria

The one-time rollout is complete when a prior-quarter replay and a live shadow run across the watchlist establish correct result identity and units, explain source gaps, recover from simulated provider failures, assemble source-backed guidance timelines and produce deduplicated alert drafts. For ongoing operations, require two successive reporting cycles where normal filing coverage progresses without direct database repairs or ticker-specific code patches. Continue applying targeted fixes when exchanges or issuers introduce genuinely new formats. The user’s recurring task should be reviewing material investment evidence and a small, specific exception list.
