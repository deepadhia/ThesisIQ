/**
 * Guidance history backfill (2 years), one bounded, resumable run. Dry-run unless --apply.
 * Also the Oracle nightly job: a newly added share gets a job row, its 2-year exchange filings are synced (saved as already
 * sent: no Telegram), and its calls / presentations / results are then read over the following runs.
 *
 *   node --env-file=.env.local backend/scripts/guidance-history-backfill.js                 (dry run: what would be read)
 *   node --env-file=.env.local backend/scripts/guidance-history-backfill.js --apply --max-llm-docs=40 --minutes=25
 *   node --env-file=.env.local backend/scripts/guidance-history-backfill.js --apply --ticker=ELECON
 *   node --env-file=.env.local backend/scripts/guidance-history-backfill.js --ticker=ELECON --revisit-skipped (dry-run)
 *   node --env-file=.env.local backend/scripts/guidance-history-backfill.js --ticker=ELECON --no-ocr --max-llm-docs=0
 *   node --env-file=.env.local backend/scripts/guidance-history-backfill.js --ticker=ELECON --revisit-empty (dry-run)
 *   node --env-file=.env.local backend/scripts/guidance-history-backfill.js --ticker=ELECON --revisit-unreadable --max-ocr-docs=1
 *   node --env-file=.env.local backend/scripts/guidance-history-backfill.js --ticker=ELECON --resync-sources
 *   node --env-file=.env.local backend/scripts/guidance-history-backfill.js --apply --night  (exits outside 00:00-07:30 IST)
 *   node --env-file=.env.local backend/scripts/guidance-history-backfill.js --apply --max-audio-docs=0  (no recording transcription)
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pool } from '../db/pool.js';
import { runLlm } from '../services/llm.service.js';
import { annotateStoredMeasures, ensureBackfillJobs, ingestPendingShares, runGuidanceHistoryBackfill } from '../services/guidance-history.service.js';
import { runShareOnboardingBootstrap, recordCandidateSyncProgress } from '../services/onboarding-backfill.service.js';
import { syncHistoryClaimsToLedger } from '../services/guidance-history-claim-sync.service.js';
import { downloadAndExtractMp3, getWhisperApiKey, isYtDlpAvailable, resolveAudioMediaUrl, transcribeAudioWithGroqWhisper }
  from '../services/audio-transcript-analyzer.service.js';

/**
 * Transcribe a filed call recording with the live worker's route (download, 16 kHz mono encode, Groq Whisper in 20-minute pieces).
 * Used only for a quarter whose call has no written transcript; the scratch file is always removed.
 */
export async function transcribeCallRecording(url, { scratchDir = path.resolve(process.cwd(), 'scratch') } = {}) {
  const resolved = await resolveAudioMediaUrl(url);
  const target = resolved?.url || url;
  if (resolved?.type === 'YOUTUBE' && !(await isYtDlpAvailable())) throw new Error('YouTube recording needs yt-dlp on this host');
  fs.mkdirSync(scratchDir, { recursive: true });
  const mp3 = path.join(scratchDir, `history_recording_${crypto.createHash('sha1').update(url).digest('hex').slice(0, 12)}.mp3`);
  try {
    await downloadAndExtractMp3(target, mp3);
    return await transcribeAudioWithGroqWhisper(mp3, { timeoutMs: 180000 });
  } finally {
    try { fs.unlinkSync(mp3); } catch { /* not created */ }
  }
}

/** True inside the overnight window (IST) that leaves the live scanner's daytime AI quota alone. */
export function insideNightWindowIst(now = new Date(), { startMinutes = 0, endMinutes = 7 * 60 + 30 } = {}) {
  const ist = new Date(now.getTime() + 5.5 * 3600000);
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return minutes >= startMinutes && minutes < endMinutes;
}

/**
 * One run from command-line style arguments. Exported so the PM2 entry (guidance-history-job.js) can call it: under PM2,
 * process.argv[1] is PM2's own container, so the "run when executed directly" check below never fires there.
 */
export async function main(argv = process.argv) {
  const arg = name => argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const apply = argv.includes('--apply');
  const tickers = arg('ticker') ? arg('ticker').toUpperCase().split(',') : null;
  const maxLlmDocs = Number(arg('max-llm-docs') || 40);
  // quarterly (non-March) results statements OCR'd per run; full-year statements are not capped by this (shared OCR quota lease)
  const maxOcrDocs = Number(arg('max-ocr-docs') || 3);
  const minutes = Number(arg('minutes') || 25);
  const revisitSkipped = argv.includes('--revisit-skipped');
  const revisitEmpty = argv.includes('--revisit-empty');
  const revisitUnreadable = argv.includes('--revisit-unreadable');
  const resyncSources = argv.includes('--resync-sources');
  const allowOcr = !argv.includes('--no-ocr');
  // recording-only calls transcribed per run (Groq Whisper free tier is metered in audio hours); 0 or no Groq key turns it off
  const maxAudioDocs = Number(arg('max-audio-docs') ?? 4);
  const transcribeAudio = maxAudioDocs > 0 && getWhisperApiKey() ? url => transcribeCallRecording(url) : null;
  try {
    const bootstrapOnly = argv.includes('--bootstrap-only');
    if (argv.includes('--night') && !insideNightWindowIst()) {
      console.log('[GUIDANCE HISTORY] outside the 00:00-07:30 IST window; nothing to do');
    } else {
      if (resyncSources && !tickers?.length) throw new Error('Provide --ticker for a source resync');
      const created = apply ? await ensureBackfillJobs(pool, { tickers }) : 0;
      if (created) console.log(`[GUIDANCE HISTORY] ${created} new share job(s) created`);
      const ingested = await ingestPendingShares(pool, { apply, tickers, resyncSources });
      if (ingested.length) console.log(`[GUIDANCE HISTORY] ingestion: ${JSON.stringify(ingested)}`);
      // Deterministic onboarding stages (8Q XBRL, adjusted price history, Reg 31 SHP --skip-conflicts)
      try {
        const boot = await runShareOnboardingBootstrap({ database: pool, tickers, apply });
        if (boot.length) console.log(`[ONBOARDING BOOTSTRAP] ${JSON.stringify(boot)}`);
      } catch (err) { console.error(`[ONBOARDING BOOTSTRAP] ${err.message}`); }
      if (!bootstrapOnly) {
        // calls read before rupee targets kept their measure: re-read the text (no AI), bounded per run; a failure never stops the run
        try {
          const measures = await annotateStoredMeasures({ database: pool, tickers, apply });
          if (measures.candidates) console.log(`[GUIDANCE HISTORY] target measures: ${JSON.stringify(measures)}`);
        } catch (err) { console.error(`[GUIDANCE HISTORY] target measures: ${err.message}`); }
        const summary = await runGuidanceHistoryBackfill({ database: pool, tickers, maxLlmDocs, maxOcrDocs, revisitSkipped, revisitEmpty, revisitUnreadable, allowOcr, apply, callLlm: runLlm,
          transcribeAudio, maxAudioDocs,
          deadline: Date.now() + minutes * 60000 });
        console.log(`[GUIDANCE HISTORY] ${JSON.stringify(summary)}`);
        // Sync newly read CALL/DECK guidance claims into management_guidance_claims as unreviewed CANDIDATE rows
        try {
          const candSync = await syncHistoryClaimsToLedger({ database: pool, tickers, apply });
          await recordCandidateSyncProgress({ database: pool, byTicker: candSync.byTicker, apply });
          if (candSync.claims) console.log(`[GUIDANCE CANDIDATES] ${JSON.stringify({ accepted: candSync.accepted, rejected: candSync.rejected, inserted: candSync.inserted })}`);
        } catch (err) { console.error(`[GUIDANCE CANDIDATES] ${err.message}`); }
      }
    }
  } catch (err) { console.error(`[GUIDANCE HISTORY] ${err.message}`); process.exitCode = 1; }
  finally { await pool.end(); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv);
