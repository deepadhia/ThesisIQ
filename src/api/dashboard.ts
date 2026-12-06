/**
 * Typed client for the admin dashboard API (backend/routes/dashboard.routes.js). The only way the browser gets data:
 * every call carries the login cookie; there is no direct database access from the browser.
 */
import { useMutation, useQuery, useQueryClient, useInfiniteQuery } from "@tanstack/react-query";
import { z } from "zod";
import { apiFetch } from "@/lib/apiFetch";

export class ApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

async function getJson<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  const res = await apiFetch(path);
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try { message = (await res.json()).error || message; } catch { /* not JSON */ }
    throw new ApiError(message, res.status);
  }
  const parsed = schema.safeParse(await res.json());
  if (!parsed.success) {
    console.error(`[api] ${path} returned an unexpected shape`, parsed.error.issues.slice(0, 5));
    throw new ApiError("The server returned data in an unexpected shape", 502);
  }
  return parsed.data;
}

const n = z.number().nullable().optional();
const s = z.string().nullable().optional();

export const FulfilmentItem = z.object({
  kind: z.string(), fy: s, status: z.string(), guidedText: s, ytdLabel: s, ytdGrowthPct: n, requiredLowPct: n, gapPts: n,
  basis: s, line: s, quote: s, source: z.object({ tier: s, url: s }), flags: z.array(z.string()).default([]),
});
export const Fulfilment = z.object({
  verdict: z.string(), verdictText: s, fulfilment: z.string(), outlook: z.string(), fiscalYear: s,
  statement: z.object({ quarterEnded: s, ytdMonths: n, scope: s, evidenceTier: s, url: s }).passthrough().nullable().optional(),
  items: z.array(FulfilmentItem),
  growthGuides: z.array(z.object({ fy: s, lo: n, hi: n, subject: s, text: s, url: s })),
  revisions: z.array(z.object({ direction: z.string(), text: s, url: s })),
  legacy: z.array(z.object({ kind: z.string(), status: z.string(), guidedText: s, flags: z.array(z.string()), usableAsLead: z.boolean() })),
  caveat: s,
});
export const Delivery = z.object({
  label: z.string(), judged: z.number(), met: z.number(), partial: z.number(), missed: z.number(),
  corroborated: z.number().default(0), conflicts: z.number().default(0), raises: z.number().default(0), cuts: z.number().default(0),
  inProgress: z.number().default(0), aheadNow: z.number().default(0), behindNow: z.number().default(0),
  statementsRead: z.number().default(0),
  job: z.object({
    status: z.string(), documentsTotal: n, documentsDone: n, lastRunAt: s, lastError: s,
    filingsIngestedAt: s.optional(),
    xbrlSyncedAt: s.optional(), xbrlQuarters: n,
    priceSyncedAt: s.optional(),
    ownershipSyncedAt: s.optional(), ownershipQuarters: n,
    candidatesSyncedAt: s.optional(), candidatesCount: n,
    thesisProvisional: z.boolean().optional(),
  }).nullable().optional(),
}).passthrough();
export const Market = z.object({
  status: s, latestReturnPct: n, baselineDate: s, latestObservationDate: s, historyGapDate: s, d5ExcessReturnPp: n,
  m1ReturnPct: n, m3ReturnPct: n, m6ReturnPct: n, m6ExcessReturnPp: n,
  intradayRelease: z.boolean().optional(),
}).passthrough();
export const Valuation = z.object({ sharePrice: n, peRatio: n, marketCapCr: n, rocePct: n, asOf: s }).nullable().optional();
export const Momentum = z.object({
  regime: z.string(),
  quartersCadence: z.string(),
  quarterSeries: z.array(z.object({ periodEnd: z.string(), revenueYoYPct: n, patYoYPct: n, patBasis: s, ebitdaMarginPct: n, sourceStatus: s })).default([]),
  ownershipFlow: z.object({ quarters: z.number(), spanLabel: s, latestQuarterLabel: s, promoter1q: n, promoterSpan: n, fii1q: n, fiiSpan: n, diiSpan: n, instSpan: n, fiiTurningUp: z.boolean().optional(), skippedQuarter: z.boolean().optional(), stale: z.boolean().optional() }).nullable().optional(),
  revisionSummary: z.object({ raises: z.number(), cuts: z.number(), mixed: z.boolean() }).nullable().optional(),
  expectations: z.object({
    deliveredRevYoYPct: n, deliveredPatYoYPct: n, patBasis: s, guidedGrowthSummary: s,
    peRatio: n, rocePct: n, impliedGrowthPct: n, impliedGrowthStatus: s,
    valuationFresh: z.boolean(), valuationAsOf: s, valuationAgeDays: n, hasValuationInputs: z.boolean().optional(),
  }).nullable().optional(),
  proofPoints: z.array(z.string()).default([]),
  cautions: z.array(z.string()).default([]),
}).nullable().optional();
export const Milestones = z.object({
  latestChanged: z.object({ stage: z.string(), summary: z.string(), date: s, sourceUrl: s, corroborations: z.number() }).nullable().optional(),
  nextExpected: s,
  provesNext: s,
  stagesObserved: z.array(z.string()).default([]),
  milestones: z.array(z.object({ stage: z.string(), summary: z.string(), date: s, sourceUrl: s, corroborations: z.number() })).default([]),
  multiHorizonTargets: z.array(z.object({ horizon: z.string(), measure: z.string(), text: z.string(), sourceUrl: s })).default([]),
}).nullable().optional();
export const WeaknessCheck = z.object({
  eligible: z.boolean(),
  label: s,
  context: s,
  disqualifiers: z.array(z.string()).default([]),
}).nullable().optional();
export const PortfolioRow = z.object({
  ticker: z.string(), companyName: z.string(), category: s, stockId: s, nextResultsDate: s,
  attention: z.string(), thesisStatus: z.string(), thesisStatusQuarter: s, currentness: s,
  result: z.object({ periodEnd: s, revenueCr: n, revenueYoYPct: n, patCr: n, patYoYPct: n, patBasis: s, patSourceUrl: s,
    ebitdaMarginPct: n, ebitdaMarginBpsDelta: n, patComparisonSourceUrl: s, url: s, filingId: s }).nullable(),
  resultScore: z.object({ strict: n, sourceMatched: n, snapshot: n, tier: s, strongScreen: z.boolean() }),
  guidanceMovement: z.string(),
  fulfilment: Fulfilment.nullable(),
  delivery: Delivery.nullable(),
  reviewedDeliverySummary: z.object({ ledgerStatus: z.string(), due: z.number(), met: z.number(), missed: z.number(),
    pending: z.number(), unresolved: z.number(), conflicts: z.number(), candidates: z.number() }).nullish(),
  thesisProvisional: z.boolean().optional(),
  valuation: Valuation,
  momentum: Momentum,
  milestones: Milestones,
  weaknessCheck: WeaknessCheck,
  market: Market,
});
export type PortfolioRow = z.infer<typeof PortfolioRow>;
export type FulfilmentItem = z.infer<typeof FulfilmentItem>;

const PortfolioResponse = z.object({ generatedAt: z.string(), cachedAt: s, refreshing: z.boolean().optional(), note: s, stocks: z.array(PortfolioRow) });

const TrackVersion = z.object({ date: z.string(), lo: z.number(), hi: z.number(), change: z.string(), quote: s, url: s, docKind: s, flags: z.array(z.string()).default([]) });
export const Track = z.object({
  kind: z.string(), fy: z.string(), label: z.string(), versions: z.array(TrackVersion), originalTiming: s,
  original: z.object({ date: z.string(), text: z.string(), quote: s, url: s }), final: z.object({ date: z.string(), text: z.string() }),
  raised: z.number(), cut: z.number(), state: z.string(),
  outcomeOnOriginal: z.object({ status: z.string(), line: s }).nullable(), outcomeOnFinal: z.object({ status: z.string(), line: s }).nullable(),
  pacing: z.array(z.object({ asOf: z.string(), ytd: s, status: z.string(), line: s, url: s, guideDate: s, guideUrl: s, guideText: s })),
  fullYearStatementUrl: s,
  evidence: z.object({ status: z.string(), checks: z.array(z.object({ field: z.string(), value: z.number(), other: z.number(), diffPct: z.number(), from: z.string(), url: s })),
    figuresFromOcr: z.boolean(), sourceKind: s.optional(), comparisonUrl: s.optional() }).nullable().optional(),
});
export type Track = z.infer<typeof Track>;

const textItem = z.object({ text: s, quote: s, url: s, reviewStatus: s }).passthrough();
export const ShareDetail = PortfolioRow.extend({
  investmentThesis: s, codes: z.object({ nse: s, bse: s }),
  thesis: z.object({ status: s, basis: s, drivers: z.array(z.any()), reviewReasons: z.array(z.any()), quarterlyHistory: z.array(z.any()) }),
  results: z.object({ latest: z.any().nullable(), history: z.array(z.any()), standalone: z.any().nullable() }),
  guidance: z.object({ targets: z.array(textItem), changes: z.array(textItem), ledgerClaims: z.array(textItem), trajectory: z.array(Track),
    reviewedDelivery: z.array(z.object({ claimId: z.string(), fiscalYear: z.string(), kind: z.string(), status: z.enum(["MET", "MISSED"]),
      originalGuide: z.string(), statement: z.string(), sourceUrl: z.string(), resultSource: z.string() })).default([]),
    openPromises: z.array(textItem.extend({ id: z.string(), metric: s, businessScope: s, targetPeriodEnd: s, status: z.string() })).default([]),
    operatingOutlook: z.array(textItem.extend({ metric: s, businessScope: s, targetPeriod: s, filingDate: s, modality: s })).default([]),
    reviewedContext: z.array(z.object({ claimId: z.string(), fiscalYear: z.string(), kind: z.string(), modality: z.string(),
      originalGuide: z.string(), statement: z.string(), sourceUrl: z.string(), resultSource: z.string() })).default([]) }),
  commentary: z.object({ challenges: z.array(textItem), initiatives: z.array(textItem), management: z.any().nullable(),
    commercialDevelopments: z.array(textItem.extend({ stage: z.string(), filingDate: s })).default([]),
    operatingHighlights: z.array(textItem.extend({ filingDate: s })).default([]) }),
  ownership: z.any().nullable(),
});
export type ShareDetail = z.infer<typeof ShareDetail>;

export const Filing = z.object({
  id: z.string(), ticker: z.string(), title: z.string(), filedAt: s, url: s, category: s, priority: s, summary: s, alertState: z.string(),
  alertSentAt: s, pipelineStatus: s, attempts: n, error: s, documentKind: s, stance: s, conviction: n, verdictSummary: s, boardReason: s,
});
export type Filing = z.infer<typeof Filing>;

const SystemResponse = z.object({
  checkedAt: z.string(),
  findings: z.array(z.object({ level: z.string(), code: z.string(), text: z.string() })),
  pipeline: z.object({ open: z.record(z.number()), parkedAlerts: z.number(), stuck: z.number(), boardBacklog: z.number(), gateEnabled: z.boolean() }),
  scanner: z.object({ lease: z.object({ updatedAt: s }).nullable() }),
  ai: z.object({ registryRefreshedAt: s, providers: z.record(z.array(z.string())), billingCooldowns: z.array(z.object({ provider: z.string(), until: z.string() })),
    quotaPause: z.object({ value: z.any(), updatedAt: s }).nullable() }),
  guidanceBackfill: z.array(z.object({
    ticker: z.string(), status: z.string(), documentsTotal: n, documentsDone: n, retrying: n, filingsIngestedAt: s, lastRunAt: s, lastError: s,
    xbrlSyncedAt: s.optional(), xbrlQuarters: n,
    priceSyncedAt: s.optional(),
    ownershipSyncedAt: s.optional(), ownershipQuarters: n,
    candidatesSyncedAt: s.optional(), candidatesCount: n,
    thesisProvisional: z.boolean().optional(),
  })),
});
export type SystemStatus = z.infer<typeof SystemResponse>;

export const dashboardKeys = {
  portfolio: ["dashboard", "portfolio"] as const,
  share: (ticker: string) => ["dashboard", "share", ticker] as const,
  filings: (ticker: string) => ["dashboard", "filings", ticker] as const,
  alerts: (days: number) => ["dashboard", "alerts", days] as const,
  system: ["dashboard", "system"] as const,
  calendar: ["dashboard", "calendar"] as const,
};

export function usePortfolio() {
  return useQuery({ queryKey: dashboardKeys.portfolio, queryFn: () => getJson("/api/dashboard/portfolio", PortfolioResponse), staleTime: 60_000 });
}
export function useShare(ticker: string) {
  return useQuery({ queryKey: dashboardKeys.share(ticker), enabled: Boolean(ticker),
    queryFn: () => getJson(`/api/dashboard/stocks/${encodeURIComponent(ticker)}`, z.object({ generatedAt: z.string(), cachedAt: s, share: ShareDetail })) });
}
export function useFilings(ticker: string) {
  return useInfiniteQuery({
    queryKey: dashboardKeys.filings(ticker), enabled: Boolean(ticker), initialPageParam: null as string | null,
    queryFn: ({ pageParam }) => getJson(`/api/dashboard/stocks/${encodeURIComponent(ticker)}/filings${pageParam ? `?before=${encodeURIComponent(pageParam)}` : ""}`,
      z.object({ filings: z.array(Filing), nextBefore: s })),
    getNextPageParam: (last) => last.nextBefore ?? null,
  });
}
export const Statement = z.object({
  periodEnd: s, fyEnded: s, ytdMonths: n, scope: s, revenueCr: n, revenueYoYPct: n, ebitdaMarginPct: n, patCr: n, patYoYPct: n, patBasis: s,
  ytdRevenueCr: n, ytdRevenueYoYPct: n, fyRevenueCr: n, fyRevenueYoYPct: n, figuresFromOcr: z.boolean(), filedAt: s, url: s,
});
export type Statement = z.infer<typeof Statement>;
export function useStatements(ticker: string) {
  return useQuery({ queryKey: ["dashboard", "statements", ticker] as const, enabled: Boolean(ticker),
    queryFn: () => getJson(`/api/dashboard/stocks/${encodeURIComponent(ticker)}/statements`, z.object({ statements: z.array(Statement) })) });
}
const IssuerTranscript = z.object({
  fiscalYear: z.number(), quarter: z.number(), callDate: z.string(), archiveUrl: z.string(), sourceUrl: z.string(),
  pdfSha256: z.string(), pages: z.number(), firstVerifiedAt: z.string(), firstPublishedAt: s,
});
export function useIssuerTranscripts(ticker: string) {
  return useQuery({ queryKey: ["dashboard", "issuer-transcripts", ticker] as const, enabled: Boolean(ticker),
    queryFn: () => getJson(`/api/dashboard/stocks/${encodeURIComponent(ticker)}/issuer-transcripts`,
      z.object({ transcripts: z.array(IssuerTranscript) })) });
}
export function useAlerts(days = 14) {
  return useQuery({ queryKey: dashboardKeys.alerts(days),
    queryFn: () => getJson(`/api/dashboard/alerts?days=${days}`, z.object({ days: z.number(), counts: z.record(z.number()), alerts: z.array(Filing) })) });
}
export function useSystem() {
  return useQuery({ queryKey: dashboardKeys.system, queryFn: () => getJson("/api/dashboard/system", SystemResponse),
    staleTime: 15_000, refetchOnWindowFocus: true, refetchInterval: 60_000 });
}
export function useCalendar() {
  return useQuery({ queryKey: dashboardKeys.calendar, queryFn: () => getJson("/api/dashboard/calendar",
    z.object({ stocks: z.array(z.object({ ticker: z.string(), companyName: z.string(), category: s, nextResultsDate: s })) })) });
}

export type StockPatch = Partial<{ investment_thesis: string | null; nse_symbol: string | null; bse_scrip_code: string | null; next_results_date: string | null; category: "Core" | "Starter" | "Watchlist" }>;
export function useUpdateStock() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, patch }: { id: string; patch: StockPatch }) => {
      const res = await apiFetch(`/api/stocks/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new ApiError(body.error || `Update failed (${res.status})`, res.status);
      return body;
    },
    onSuccess: () => { void qc.invalidateQueries({ queryKey: ["dashboard"] }); },
  });
}

export const ReviewCandidate = z.object({
  id: z.string(), ticker: z.string(), reviewStatus: z.string(), metricKey: z.string(),
  businessScope: s, accountingScope: s, targetPeriod: z.string(), targetPeriodEnd: s,
  unit: z.string(), targetLow: n, targetHigh: n, comparison: s, modality: z.string(),
  speakerRole: s, sourceQuote: z.string(), sourceUrl: s, filingDate: s,
  claimIdentitySha256: z.string(), reviewedBy: s, reviewedAt: s,
});
export type ReviewCandidate = z.infer<typeof ReviewCandidate>;

export function useReviewQueue(ticker?: string) {
  const query = ticker && ticker !== "ALL" ? `?ticker=${encodeURIComponent(ticker)}` : "";
  return useQuery({
    queryKey: ["dashboard", "guidance-review-queue", ticker || "ALL"] as const,
    queryFn: () => getJson(`/api/dashboard/guidance/review-queue${query}`, z.object({ candidates: z.array(ReviewCandidate) })),
    staleTime: 15_000,
  });
}

export function useSubmitGuidanceReview() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (decisions: Array<{ kind: "CLAIM" | "EVALUATION"; id: string; decision: "REVIEWED" | "REJECTED"; expectedHash: string }>) => {
      const res = await apiFetch("/api/dashboard/guidance/review", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decisions }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new ApiError(body.error || `Review failed (${res.status})`, res.status);
      return body as { reviewed: number };
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["dashboard"] });
    },
  });
}
