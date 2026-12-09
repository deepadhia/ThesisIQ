import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeNseAnnouncement, cleanAttachmentRef } from '../services/announcement.service.js';
import { classifyFilingCategory } from '../services/filing-classifier.service.js';
import { formatAnnouncementMessage, formatPipelineFailureAlert } from '../services/telegram.service.js';
import { evaluatePipelineHealth } from '../services/pipeline-health.service.js';
import { downloadTranscriptsPipeline } from '../services/transcripts.service.js';
import { classifyAllocationRelevance, buildAllocationLine } from '../services/allocation-relevance.service.js';
import { buildDigestItem, buildSignalRationale, formatConcallHighlightsBlock, formatThesisDigestMessage } from '../services/thesis-digest.service.js';
import { runLlmPrompt, resetLlmState } from '../services/llm-failover.service.js';
import { evaluateLlmHealth } from '../services/llm-health.service.js';
import { BILLING_COOLDOWN_MS } from '../services/llm.service.js';
import { applyInstitutionalGuard } from '../services/institutional-guard.service.js';

describe('Production Telegram bugfixes', () => {
  describe('1. NSE missing attachment "-" placeholder & Clarification routing (GRAVITA)', () => {
    it('treats "-", "null", and blank attchmntFile values as null and never generates /corporate/- URLs', () => {
      expect(cleanAttachmentRef('-')).toBeNull();
      expect(cleanAttachmentRef('  -  ')).toBeNull();
      expect(cleanAttachmentRef('null')).toBeNull();
      expect(cleanAttachmentRef('GRAVITA_07122026.pdf')).toBe('GRAVITA_07122026.pdf');

      const norm = normalizeNseAnnouncement({
        seq_id: '24756199',
        desc: 'Clarification - Financial Results',
        attchmntFile: '-',
        dt: '07-Dec-2026 12:12:30',
        attchmntText: 'Exchange sought clarification on financial results.'
      });
      expect(norm.attachment).toBeNull();
      expect(norm.NEWS_ID).toBe('24756199');
      expect(norm.ALT_IDS).toEqual(['24756199']);
    });

    it('classifies Clarification - Financial Results as ROUTINE_COMPLIANCE rather than QUARTERLY_EARNINGS', () => {
      const cat = classifyFilingCategory(
        'Clarification - Financial Results',
        'Clarification - Financial Results under SEBI Regulation 33 requested by exchange.',
        null
      );
      expect(cat).toBe('ROUTINE_COMPLIANCE');
    });

    it('escapes or avoids raw needs_review underscores in Telegram Markdown failure & health alerts', () => {
      const failAlert = formatPipelineFailureAlert({
        ticker: 'GRAVITA',
        title: 'Clarification - Financial Results',
        attempts: 3,
        lastError: 'HTTP 404 on attachment',
        status: 'needs_review'
      });
      expect(failAlert).not.toContain("'needs_review'");

      const healthFindings = evaluatePipelineHealth({
        stuck: [], parkedAlerts: [], boardBacklog: [], misroutedResults: [], resultsWithoutNumbers: [],
        conflicts: [], gateEnabled: true, unreadableSources: [], guidanceTablesMissing: false,
        unresolvedDeadLetters: [{ ticker: 'GRAVITA', title: 'Clarification - Financial Results' }]
      });
      expect(healthFindings[0].text).not.toContain("'needs_review'");
    });
  });

  describe('2. Nightly reconciliation transcript pipeline reports only newly written files', () => {
    it('returns downloadedSymbols=[] even when merge rewrites metadata JSON files without downloading filings', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tiq-tx-empty-'));
      try {
        fs.mkdirSync(path.join(tmpDir, 'ANANTRAJ', 'Q2_FY27'), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'ANANTRAJ', 'Q2_FY27', 'meta.json'), '[]');
        fs.writeFileSync(path.join(tmpDir, 'download_log.json'), '{}');
        const res = await downloadTranscriptsPipeline({
          window: '3q',
          symbols: ['ANANTRAJ', 'JYOTICNC'],
          useWatchlist: false,
          onlyMissing: false,
          uploadAfterDownload: false,
          dataDir: tmpDir,
          runners: {
            historical: async () => ({ code: 0 }),
            screener: async () => ({}),
            merge: async () => {
              // Simulate mergeScreenerIntoNse.js rewriting meta.json on every run
              fs.writeFileSync(path.join(tmpDir, 'ANANTRAJ', 'Q2_FY27', 'meta.json'), '[{"source":"nse"}]');
              fs.writeFileSync(path.join(tmpDir, 'download_log.json'), '{"updated":true}');
              return { code: 0 };
            }
          }
        });
        expect(res.downloadedSymbols).toEqual([]);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('returns only the symbol that gained a new file during this run', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tiq-tx-new-'));
      try {
        fs.mkdirSync(path.join(tmpDir, 'ANANTRAJ'), { recursive: true });
        fs.writeFileSync(path.join(tmpDir, 'ANANTRAJ', 'existing.pdf'), 'old-data');
        const res = await downloadTranscriptsPipeline({
          window: '3q',
          symbols: ['ANANTRAJ', 'JYOTICNC'],
          useWatchlist: false,
          onlyMissing: false,
          uploadAfterDownload: false,
          dataDir: tmpDir,
          runners: {
            historical: async ({ symbolFilter }) => {
              if (symbolFilter === 'JYOTICNC') {
                fs.mkdirSync(path.join(tmpDir, 'JYOTICNC'), { recursive: true });
                fs.writeFileSync(path.join(tmpDir, 'JYOTICNC', 'q2_transcript.pdf'), 'new-pdf-bytes');
              }
              return { code: 0 };
            },
            screener: async () => ({}),
            merge: async () => ({ code: 0 })
          }
        });
        expect(res.downloadedSymbols).toEqual(['JYOTICNC']);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('3. INOXINDIA cross-exchange paraphrased press release dedup & allocation noise', () => {
    const bsePrior = {
      action: 'HOLD / MONITOR',
      conviction: 5,
      hurdleStatus: 'PASS',
      assessment: [],
      guidanceChanges: [],
      growthInitiatives: [
        'MoU with Gujarat Government for ₹500 crore investment to strengthen advanced cryogenic manufacturing and space-sector manufacturing ecosystem'
      ]
    };

    it('suppresses a paraphrased NSE press release covering the exact same ₹500 Cr Gujarat MoU', () => {
      const nseRel = classifyAllocationRelevance({
        current: {
          action: 'HOLD / MONITOR',
          conviction: 6,
          hurdleStatus: 'PASS',
          assessment: [],
          guidanceChanges: [],
          stanceAuthoritative: false,
          growthInitiatives: [
            'Signing of a ₹500 crore MoU with Gujarat Government to invest in Savli and Kandla facilities for space-sector and advanced cryogenic manufacturing'
          ]
        },
        previous: bsePrior
      });
      expect(nseRel.push).toBe(false);
    });

    it('does not suppress distinct ₹500 Cr contracts or capex initiatives sharing generic wording', () => {
      const contractPrev = {
        action: 'HOLD / MONITOR',
        conviction: 6,
        hurdleStatus: 'PASS',
        assessment: [],
        guidanceChanges: [],
        growthInitiatives: ['Bagged ₹500 crore contract from Reliance Industries for Jamnagar plant']
      };
      const distinctCounterparty = classifyAllocationRelevance({
        current: {
          action: 'HOLD / MONITOR',
          conviction: 6,
          hurdleStatus: 'PASS',
          assessment: [],
          guidanceChanges: [],
          stanceAuthoritative: false,
          growthInitiatives: ['Bagged ₹500 crore contract from Tata Power']
        },
        previous: contractPrev
      });
      expect(distinctCounterparty.push).toBe(true);

      const sitePrev = {
        ...contractPrev,
        growthInitiatives: ['Signed ₹500 crore capex project for Chennai plant']
      };
      const distinctSite = classifyAllocationRelevance({
        current: {
          action: 'HOLD / MONITOR',
          conviction: 6,
          hurdleStatus: 'PASS',
          assessment: [],
          guidanceChanges: [],
          stanceAuthoritative: false,
          growthInitiatives: ['Signed ₹500 crore capex project for Pune plant']
        },
        previous: sitePrev
      });
      expect(distinctSite.push).toBe(true);
    });

    it('does not render a 1-point conviction jitter inside the same stance as an arrow transition', () => {
      const line = buildAllocationLine({
        reasons: ['new development'],
        current: { action: 'HOLD / MONITOR', conviction: 6 },
        previous: { action: 'HOLD / MONITOR', conviction: 5 }
      });
      expect(line).toContain('stance unchanged');
      expect(line).not.toMatch(/HOLD \/ MONITOR \(5\/10\) → HOLD \/ MONITOR \(6\/10\)/);
    });
  });

  describe('4. Digest cleanliness (no "March 2028 by March 2028", no bogus ANALYST TAKE on PRESS, no lacks-statements concern)', () => {
    it('does not duplicate timeline in guidance lines when target_value already contains it', () => {
      const item = buildDigestItem({
        kind: 'CONCALL',
        title: 'Concall Transcript',
        filedAt: '2026-12-03',
        verdict: {
          commitments: [{
            metric: 'Project Completion Timeline',
            target_value: 'March 2028',
            timeline: 'March 2028',
            statement: 'Complete U.S. space project order by March 2028',
            status: 'ON_TRACK'
          }]
        }
      });
      expect(item.guidance.join(' ')).not.toContain('March 2028 by March 2028');
    });

    it('does not render ANALYST TAKE with PR positives on a Press Release digest item', () => {
      const item = buildDigestItem({
        kind: 'PRESS',
        title: 'Press Release',
        filedAt: '2026-12-03',
        verdict: {
          action_signal: 'HOLD',
          conviction_score: 6,
          concall_highlights: {
            key_takeaway: 'Signed ₹500 Cr MoU with Gujarat Government.',
            key_positives: ['Target of about 1,200 jobs'],
            growth_initiatives: ['Signed a ₹500 Cr MoU with Gujarat Government for cryogenic manufacturing.']
          }
        }
      });
      const block = formatConcallHighlightsBlock(item);
      expect(block).not.toContain('ANALYST TAKE');
    });

    it('omits nonsensical "main concern: Filing is a press release... lacks financial statements" boilerplate from Signal Rationale', () => {
      const item = buildDigestItem({
        kind: 'PRESS',
        title: 'Press Release',
        filedAt: '2026-12-03',
        verdict: {
          action_signal: 'HOLD',
          conviction_score: 6,
          key_concerns_and_drags: [
            'Filing is a press release regarding a strategic MoU and lacks Q2 FY27 financial statements, revenue numbers, or margin metrics.'
          ],
          concall_highlights: {
            growth_initiatives: ['Signed a ₹500 Cr MoU with Gujarat Government for cryogenic manufacturing.']
          }
        }
      });
      const board = [{ driver: 'Cryogenic exports', status: 'ON_TRACK', grounded: true, evidence: 'Gujarat MoU signed', materiality: 'HIGH' }];
      const rationaleNoFakeConcern = buildSignalRationale({ lead: item, board, concall: { status: 'ANALYSED' }, signal: 'HOLD / MONITOR' });
      expect(rationaleNoFakeConcern).toContain('3️⃣ *This filing');
      expect(rationaleNoFakeConcern).not.toMatch(/lacks Q2 FY27 financial statements/i);

      const genuineOmissionItem = buildDigestItem({
        kind: 'PRESS',
        title: 'Press Release',
        filedAt: '2026-12-03',
        verdict: {
          action_signal: 'HOLD',
          conviction_score: 6,
          key_concerns_and_drags: [
            'Press release lacks order value, EBITDA margin, and funding details.'
          ],
          concall_highlights: {
            growth_initiatives: ['Awarded municipal solar street lighting mandate.']
          }
        }
      });
      const rationaleWithGenuine = buildSignalRationale({ lead: genuineOmissionItem, board, concall: { status: 'ANALYSED' }, signal: 'HOLD / MONITOR' });
      expect(rationaleWithGenuine).toContain('Press release lacks order value, EBITDA margin, and funding details.');
    });
  });

  describe('5. LLM Failover avoids burning budget on consecutive Gemini failures and quarantines HTTP 402 longer', () => {
    beforeEach(() => resetLlmState());

    it('rotates to an untried backup family (NIM) after consecutive Gemini failures instead of starving NIM until timeout', async () => {
      const providers = [
        { name: 'gemini-3.5-flash-lite', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', key: 'gm', model: 'gemini-3.5-flash-lite', timeoutMs: 25000, maxInputTokens: 900000 },
        { name: 'gemini-3.1-flash-lite', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', key: 'gm', model: 'gemini-3.1-flash-lite', timeoutMs: 25000, maxInputTokens: 900000 },
        { name: 'gemini-3.1-flash-lite-preview', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', key: 'gm', model: 'gemini-3.1-flash-lite-preview', timeoutMs: 25000, maxInputTokens: 900000 },
        { name: 'gemini-3.6-flash', url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', key: 'gm', model: 'gemini-3.6-flash', timeoutMs: 40000, maxInputTokens: 900000 },
        { name: 'nim-minimax', url: 'https://integrate.api.nvidia.com/v1/chat/completions', key: 'nv', model: 'minimaxai/minimax-m2.5', timeoutMs: 20000, maxInputTokens: 128000 }
      ];
      let clock = 0;
      const called = [];
      const fetchImpl = vi.fn(async (url, init) => {
        const model = JSON.parse(init.body).model;
        called.push(model);
        if (url.includes('generativelanguage')) {
          clock += 16000; // Two Gemini calls burn 32s of 45s budget
          return { ok: false, status: 503, statusText: 'Service Unavailable', headers: new Headers(), json: async () => ({}) };
        }
        return { ok: true, status: 200, statusText: 'OK', headers: new Headers(), json: async () => ({ choices: [{ message: { content: 'nim-ok' } }] }) };
      });
      const out = await runLlmPrompt('sys', 'user', { providers, fetchImpl, sleepImpl: async () => {}, now: () => clock, maxTotalMs: 45000 });
      expect(out).toBe('nim-ok');
      expect(called).toContain('minimaxai/minimax-m2.5');
      expect(called.filter(m => m.startsWith('gemini')).length).toBeLessThanOrEqual(2);
    });

    it('keeps billing cooldown >= 48 hours and dead-provider alert cooldown >= 72 hours', () => {
      expect(BILLING_COOLDOWN_MS).toBeGreaterThanOrEqual(48 * 60 * 60 * 1000);
      const issues = evaluateLlmHealth({ calls: 2, succeeded: 1, failedCalls: 0, providers: { 'openrouter-x': { ok: 0, fail: 1, permanent: true, lastStatus: 402 } } }, 3);
      expect(issues[0].cooldownHours).toBeGreaterThanOrEqual(72);
    });
  });

  describe('6. QPOWER formatting & grounding for Indian Rupee / equity swap amounts', () => {
    it('renders array-typed key_omissions_or_risks as clean spaced items instead of comma-crushed string', () => {
      const msg = formatAnnouncementMessage({
        ticker: 'QPOWER',
        companyName: 'Quality Power Electrical',
        title: 'Announcement under Regulation 30 (LODR)-Allotment',
        filing_category: 'CAPITAL_RAISE',
        priority: 'HIGH',
        impact: 'NEUTRAL',
        summary: 'Preferential allotment of 10,17,123 equity shares in a non-cash swap.',
        eventAnalysis: {
          extracted_data: {
            raise_type: 'Preferential Issue',
            use_of_proceeds: 'Swap for 1,04,66,544 Winwin shares.',
            key_omissions_or_risks: [
              'No cash consideration disclosed.',
              'Issue price per share not disclosed.',
              'Post-issue shareholding percentages not disclosed.'
            ]
          }
        }
      });
      expect(msg).not.toContain('not disclosed.,Post-issue');
      expect(msg).toContain('No cash consideration disclosed.');
      expect(msg).toContain('Post-issue shareholding percentages not disclosed.');
    });

    it('preserves grounded summary when Indian Rupees (82,36,86,540) or share counts are expressed in Crores/Lakhs', () => {
      const rawText = 'The Preferential Issue Committee allotted 10,17,123 equity shares against transfer of 1,04,66,544 shares of Winwin Speciality Insulators Limited. Paid-up equity share capital increased from INR 81,35,15,310/- consisting of 8,13,51,531 shares to INR 82,36,86,540/- consisting of 8,23,68,654 shares of face value INR 10 each.';
      const guarded = applyInstitutionalGuard({
        summary: 'Allotted 10.17 lakh equity shares in a non-cash swap for 1.05 crore shares of Winwin Speciality Insulators, raising paid-up capital to ₹82.37 Cr.',
        action_signal: 'HOLD',
        conviction_score: 5,
        _raw_text: rawText
      }, null, 'Announcement under Regulation 30 (LODR)-Allotment', 'QPOWER');
      expect(guarded.summary).not.toContain('Figures quoted by the model could not be verified');
      expect(guarded.summary).toContain('Winwin');

      // Ensure fabricated amounts are STILL dropped!
      const bad = applyInstitutionalGuard({
        summary: 'Company raised ₹950 Cr in fresh cash from global sovereign wealth funds.',
        action_signal: 'HOLD',
        conviction_score: 5,
        _raw_text: rawText
      }, null, 'Announcement under Regulation 30 (LODR)-Allotment', 'QPOWER');
      expect(bad.summary).toContain('Figures quoted by the model could not be verified');

      // Ensure bare PIN codes, scrip codes, and 8-digit dates NEVER ground hallucinated lac / Cr / >=100 claims!
      const nonFinancialText = 'Notice under Reg 30: Change in Directorate at Registered Office Vadodara - 390010. BSE Scrip Code: 544376. Filing Date: 07122026.';
      const hallucinatedFromIds = applyInstitutionalGuard({
        summary: 'Company announced a ₹3.90 lakh fine and ₹5.44 lakh compliance fee alongside a ₹71.22 lakh grant.',
        action_signal: 'HOLD',
        conviction_score: 5,
        _raw_text: nonFinancialText
      }, null, 'Directorate Update', 'EXAMPLE');
      expect(hallucinatedFromIds.summary).toContain('Figures quoted by the model could not be verified');

      const hallucinatedLacAndBigCr = applyInstitutionalGuard({
        summary: 'Company reported a ₹71.22 lac penalty and ₹390 Cr settlement.',
        action_signal: 'HOLD',
        conviction_score: 5,
        _raw_text: nonFinancialText
      }, null, 'Directorate Update', 'EXAMPLE');
      expect(hallucinatedLacAndBigCr.summary).toContain('Figures quoted by the model could not be verified');

      // Ensure large numbers already denominated in crores/lakhs (including decimals or 3+ comma groups) never masquerade as raw counts!
      const croreSourceText = 'Total addressable market is Rs. 50000.50 crores, 1,00,000.50 crores capex pool, and 10,00,00,000 crores long-term GDP.';
      const crossUnitTrick = applyInstitutionalGuard({
        summary: 'Signed an immediate ₹0.50 lakh consulting contract and ₹1.00 lakh retainer.',
        action_signal: 'HOLD',
        conviction_score: 5,
        _raw_text: croreSourceText
      }, null, 'Business Update', 'EXAMPLE');
      expect(crossUnitTrick.summary).toContain('Figures quoted by the model could not be verified');

      // Loop 1 (1-2 digit Cr figures) must also accept verified Crores values converted from MILLIONS statements!
      const millionsSummary = applyInstitutionalGuard({
        summary: 'PAT reached ₹42.44 Cr this quarter despite raw tables printed in millions.',
        action_signal: 'HOLD',
        conviction_score: 6,
        _raw_text: 'Consolidated financial results (in Rs. Millions): Revenue from operations 2936.00; Profit after tax 424.40 for the quarter.'
      }, { isFinancialResult: true, unit: 'MILLIONS', revenue: 293.6, patConsolidated: 42.44, patAttributable: 42.44 }, 'Outcome of Board Meeting', 'QPOWER');
      expect(millionsSummary.summary).toContain('₹42.44 Cr');
    });
  });
});
