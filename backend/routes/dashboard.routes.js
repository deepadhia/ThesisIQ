/**
 * Admin dashboard API. Mounted after requireAuth in app.js: every route needs the login cookie. Read-only except PATCH
 * /api/stocks/:id, which accepts a whitelist of editable fields. The browser never talks to the database directly.
 */
import express from 'express';
import { pool } from '../db/pool.js';
import { getBoard, listAlerts, listFilings, listReviewCandidates, listStatements, portfolioRows, resetBoardCache, shareDetail, systemStatus, trackedStocks } from '../services/dashboard.service.js';
import { listIssuerTranscripts } from '../services/issuer-history-evidence.service.js';
import { reviewManagementGuidanceEvidence } from '../services/management-guidance-review.service.js';

export const dashboardRouter = express.Router();

const TICKER = /^[A-Z0-9&.-]{1,20}$/;
const send = (res, body) => res.set('Cache-Control', 'private, max-age=30').json(body);
const fail = (res, err, label) => {
  console.error(`[DASHBOARD] ${label}: ${err.message}`);
  res.status(500).json({ error: `${label} unavailable` });   // no stack traces or SQL to the browser
};

dashboardRouter.get('/api/dashboard/portfolio', async (_req, res) => {
  try {
    const [bundle, stocks] = await Promise.all([getBoard(pool), trackedStocks(pool)]);
    send(res, { generatedAt: bundle.board.generatedAt, cachedAt: bundle.cachedAt, refreshing: bundle.refreshing, note: bundle.board.note,
      stocks: portfolioRows(bundle, stocks) });
  } catch (err) { fail(res, err, 'portfolio'); }
});

dashboardRouter.get('/api/dashboard/stocks/:ticker', async (req, res) => {
  const ticker = String(req.params.ticker || '').toUpperCase();
  if (!TICKER.test(ticker)) return res.status(400).json({ error: 'invalid ticker' });
  try {
    const [bundle, stocks] = await Promise.all([getBoard(pool), trackedStocks(pool)]);
    const detail = shareDetail(bundle, ticker, stocks);
    if (!detail) return res.status(404).json({ error: 'not a tracked share' });
    send(res, { generatedAt: bundle.board.generatedAt, cachedAt: bundle.cachedAt, share: detail });
  } catch (err) { fail(res, err, 'share'); }
});

dashboardRouter.get('/api/dashboard/stocks/:ticker/filings', async (req, res) => {
  const ticker = String(req.params.ticker || '').toUpperCase();
  if (!TICKER.test(ticker)) return res.status(400).json({ error: 'invalid ticker' });
  const before = req.query.before && !Number.isNaN(Date.parse(String(req.query.before))) ? String(req.query.before) : null;
  try { send(res, await listFilings(pool, { ticker, before, limit: req.query.limit })); }
  catch (err) { fail(res, err, 'filings'); }
});

dashboardRouter.get('/api/dashboard/stocks/:ticker/statements', async (req, res) => {
  const ticker = String(req.params.ticker || '').toUpperCase();
  if (!TICKER.test(ticker)) return res.status(400).json({ error: 'invalid ticker' });
  try { send(res, await listStatements(pool, { ticker })); }
  catch (err) { fail(res, err, 'statements'); }
});

dashboardRouter.get('/api/dashboard/stocks/:ticker/issuer-transcripts', async (req, res) => {
  const ticker = String(req.params.ticker || '').toUpperCase();
  if (!TICKER.test(ticker)) return res.status(400).json({ error: 'invalid ticker' });
  try { send(res, await listIssuerTranscripts(pool, { ticker })); }
  catch (err) { fail(res, err, 'issuer transcripts'); }
});

dashboardRouter.get('/api/dashboard/alerts', async (req, res) => {
  const state = req.query.state && /^[A-Z_]{3,30}$/.test(String(req.query.state)) ? String(req.query.state) : null;
  try { send(res, await listAlerts(pool, { days: req.query.days, state })); }
  catch (err) { fail(res, err, 'alerts'); }
});

dashboardRouter.get('/api/dashboard/system', async (_req, res) => {
  try { res.set('Cache-Control', 'no-store').json(await systemStatus(pool)); }
  catch (err) { fail(res, err, 'system status'); }
});

dashboardRouter.get('/api/dashboard/calendar', async (_req, res) => {
  try {
    const stocks = await trackedStocks(pool);
    send(res, { stocks: stocks.map((s) => ({ ticker: s.ticker, companyName: s.company_name, category: s.category, nextResultsDate: s.next_results_date })) });
  } catch (err) { fail(res, err, 'calendar'); }
});

dashboardRouter.get('/api/dashboard/guidance/review-queue', async (req, res) => {
  const ticker = req.query.ticker ? String(req.query.ticker).toUpperCase() : null;
  if (ticker && !TICKER.test(ticker)) return res.status(400).json({ error: 'invalid ticker' });
  const status = req.query.status ? String(req.query.status).toUpperCase() : 'CANDIDATE';
  try {
    res.set('Cache-Control', 'no-store').json(await listReviewCandidates(pool, { ticker, status, limit: req.query.limit }));
  } catch (err) { fail(res, err, 'guidance review queue'); }
});

dashboardRouter.post('/api/dashboard/guidance/review', async (req, res) => {
  const decisions = req.body?.decisions;
  if (!Array.isArray(decisions) || !decisions.length || decisions.length > 100) {
    return res.status(400).json({ error: '1–100 review decisions are required' });
  }
  const reviewer = String(req.admin?.username || 'dashboard-admin').trim();
  try {
    const result = await reviewManagementGuidanceEvidence({ reviewer, decisions }, { database: pool, apply: true });
    resetBoardCache();
    console.log(`[DASHBOARD] ${reviewer} reviewed ${result.reviewed} guidance claim(s)`);
    res.json({ reviewed: result.reviewed, candidates: result.candidates });
  } catch (err) {
    const status = /Invalid review|Candidate .* is missing|Original claim|Evidence hash|Review conflict/i.test(err.message) ? 400 : 500;
    console.error(`[DASHBOARD] guidance review: ${err.message}`);
    res.status(status).json({ error: status === 400 ? err.message : 'guidance review unavailable' });
  }
});

/** Editable fields only. Validated, parameterised, and the cached board is left to refresh on its own timer. */
export const EDITABLE = {
  investment_thesis: (v) => (v === null || (typeof v === 'string' && v.length <= 20000) ? v : undefined),
  nse_symbol: (v) => (v === null || (typeof v === 'string' && TICKER.test(v.toUpperCase())) ? (v && v.toUpperCase()) : undefined),
  bse_scrip_code: (v) => (v === null || (typeof v === 'string' && /^\d{6}$/.test(v)) ? v : undefined),
  next_results_date: (v) => (v === null || (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v))) ? v : undefined),
  // the stocks_category_check constraint allows exactly these; only Core/Watchlist are tracked by the scanner
  category: (v) => (['Core', 'Starter', 'Watchlist'].includes(v) ? v : undefined)
};
export function validatePatch(body = {}) {
  const fields = {}, errors = [];
  for (const [key, value] of Object.entries(body || {})) {
    if (!EDITABLE[key]) { errors.push(`${key} is not editable`); continue; }
    const clean = EDITABLE[key](value);
    if (clean === undefined) errors.push(`${key} is invalid`); else fields[key] = clean;
  }
  return { fields, errors };
}

dashboardRouter.patch('/api/stocks/:id', async (req, res) => {
  const id = String(req.params.id || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'invalid id' });
  const { fields, errors } = validatePatch(req.body);
  if (errors.length || !Object.keys(fields).length) return res.status(400).json({ error: errors.join('; ') || 'nothing to update' });
  try {
    const keys = Object.keys(fields);
    const { rows } = await pool.query(`UPDATE stocks SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1
      RETURNING id, ticker, category, nse_symbol, bse_scrip_code, next_results_date`, [id, ...keys.map((k) => fields[k])]);
    if (!rows.length) return res.status(404).json({ error: 'stock not found' });
    console.log(`[DASHBOARD] ${req.admin?.username || 'admin'} updated ${rows[0].ticker}: ${keys.join(', ')}`);
    res.json({ stock: rows[0] });
  } catch (err) { fail(res, err, 'update'); }
});
