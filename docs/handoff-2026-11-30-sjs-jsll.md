# Handoff: SJS results and JSLL health alerts (30 November 2026)

## Incident and verified causes

- The SJS Results Flash sent on 23 November came from announcement `dc8731ef-8509-4485-b4f0-8bae385a7614`. Its BSE PDF says it is an unchanged, machine-readable resubmission of the 4 November Q2 FY27 results. The pipeline treated it as new results, parsed standalone revenue of ₹157.94 Cr, sent another alert, and overwrote the Q2 snapshot with standalone numbers and ADD.
- The original 4 November NSE result, `04b82c32-627d-45e6-bd08-fd2c902fe7f1`, yields verified consolidated revenue ₹282.73 Cr and attributable PAT ₹58.03 Cr for the quarter ended 30 September. The parser uses OCR for two damaged statement pages. FY28 guidance must not be paced against Q2 FY27.
- The repeated JSLL system check came from the 19 November written transcript `9e5d6875-e046-4ee3-8fe8-666ef0a7937d`, whose first of four highlight ranges had failed, plus the earlier audio row `39c970de-6361-434f-8d1c-3972ef5cb3ec`, which had commitments but no structured guidance. The written transcript supplies the complete event-level guidance.

## Implemented

- `filing-classifier.service.js` identifies explicitly unchanged technical results resubmissions using the source letter and a UTC-stable period date. `quarterly-deepdive-worker.js` suppresses one only when an earlier sent, verified consolidated result exists for that exact period and the new readable consolidated figures do not conflict. Changed filings, missing prior verified results, and conflicting figures continue through normal processing.
- The worker treats a standalone-only extraction from a document with consolidated statements as partial. It cannot authorize a buy or overwrite the quarterly snapshot. The alert says consolidated numbers could not be verified.
- `guidance-scope.js` only paces annual guidance against the matching fiscal year. Historical 100-point scores are normalized before display on a ten-point scale.
- `pipeline-health.service.js` fingerprints findings and repeats unchanged findings weekly, while sending new findings promptly after the evening threshold. An audio guidance gap is covered when a later completed written transcript for the same reporting period has complete highlights and structured guidance.
- Snapshot persistence now follows the recent guidance-cut veto. This was caught during live SJS replay: the first restored consolidated snapshot incorrectly stored STRONG BUY/9 while the verdict was vetoed. A regression test now checks both snapshot action and raw verdict.

## Live repair and verification

- Replayed the JSLL written transcript with `reprocess-followup-filings.js --ids 9e5d6875-e046-4ee3-8fe8-666ef0a7937d --apply`, using its backup and suppressing Telegram. All 4/4 parts completed; six structured guidance bullets are present. Report: `scratch/followup-replay-report-2026-11-29T18-27-10-703Z.json`.
- Replayed the original SJS result with `reprocess-results-snapshots.js --ids 04b82c32-627d-45e6-bd08-fd2c902fe7f1 --apply`, backed up and Telegram suppressed. Final log: `scratch/sjs-original-result-replay-final-2026-11-30.log`. The Q2 snapshot now points to that original filing and stores consolidated revenue ₹282.73 Cr, attributable PAT ₹58.03 Cr, `HOLD / MONITOR`, conviction 5/10 after a recent guidance-cut veto.
- `audit-recent-output.js --days 14` on 30 November returned `findings: []` and `healthQueryErrors: []` locally. It still lists the JSLL transcript in `suspicious` because `repairFollowupsPending` remains true; that flag belongs to optional stock synthesis refresh, not highlight completeness. The actual highlight state is COMPLETE (4/4). `refresh-pending-syntheses.js --ticker JSLL` dry-run selected no work (`expectedReports: 4`), so this flag appears stale; clear it only through a backed-up generic cleanup/reconciliation path.
- The historical bad SJS 23 November announcement and already delivered Telegram message remain in history. The saved Q2 snapshot is repaired. Decide whether to add a backed-up generic replay path to mark historical unchanged resubmission rows suppressed; do not patch rows manually.

## Deployment and checks

- These code changes are local and uncommitted. Oracle PM2 and GitHub failover still run deployed code until an approved commit/deploy. Do not describe the new prevention or health cadence as live until deployed and `backend/scripts/smoke-check.js` passes on the server.
- After the last worker edit, the required gates ran in order and passed: `npm run lint:backend` (zero errors), `npm run test:heart` (21 files, 580 tests), `npm test` (92 files, 1,232 tests). Logs are `scratch/sjs-jsll-lint-final-2026-11-30.log`, `scratch/sjs-jsll-heart-final-2026-11-30.log`, and `scratch/sjs-jsll-full-final-2026-11-30.log`. The focused guidance-veto test failed before the snapshot-order fix and passed afterward; the focused health coverage test passed. `git diff --check` passed with only line-ending conversion warnings.
- Other suspicious output in the recent audit, including a TRANSRAILL litigation claim and unrelated QPOWER alerts, was outside this incident and has not been verified here. Do not claim all alert quality issues are resolved.
