import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { RefreshCw } from "lucide-react";
import { usePortfolio, type PortfolioRow } from "@/api/dashboard";
import { Empty, ErrorState, Loading, PageHeader, SourceLink, StatusPill, fmtDate, fmtPct, humanize, pctTone } from "@/components/dashboard/primitives";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

const VERDICT_ORDER = ["FULFILLING_AND_PROMISING", "FULFILLING", "PARTLY_FULFILLING", "PROMISING_NOT_YET_PROVEN", "AT_RISK", "NO_TRACKABLE_GUIDANCE"];
const MOMENTUM_ORDER = ["COMPOUNDING_STRONG", "INFLECTING_WATCH", "MIXED_OR_DIGESTING", "LAGGING_OR_DEVIATING"];
const DELIVERY_ORDER = ["DELIVERS_ON_GUIDANCE", "ONE_GUIDE_JUDGED_MET", "MIXED_DELIVERY", "ONE_GUIDE_JUDGED_PARTIAL", "ONLY_MID_YEAR_GUIDES_JUDGED", "NO_FULL_YEAR_GUIDE_JUDGED_YET",
  "ONE_GUIDE_JUDGED_MISSED", "PROMISES_MORE_THAN_DELIVERS", "NO_NUMERIC_GUIDANCE_FOUND"];
type SortKey = "guidance" | "momentum" | "m6" | "delivery" | "market" | "ticker";

const rank = (list: string[], v?: string | null) => { const i = list.indexOf(v || ""); return i < 0 ? list.length : i; };

function shortQuarter(periodEnd: string) {
  const m = /^(\d{4})-(\d{2})/.exec(periodEnd);
  if (!m) return periodEnd;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  if (mo === 3) return `Q4 '${String(y).slice(2)}`;
  if (mo === 6) return `Q1 '${String(y + 1).slice(2)}`;
  if (mo === 9) return `Q2 '${String(y + 1).slice(2)}`;
  if (mo === 12) return `Q3 '${String(y + 1).slice(2)}`;
  return periodEnd.slice(0, 7);
}

function MomentumCell({ row }: { row: PortfolioRow }) {
  const m = row.momentum;
  const v = row.valuation;
  const exp = m?.expectations;
  const wc = row.weaknessCheck;
  if (!m) return <span className="text-xs text-muted-foreground">not computed</span>;
  const series = m.quarterSeries.slice(-4);
  return (
    <div className="space-y-1 text-xs">
      <div className="flex flex-wrap items-center gap-1">
        <StatusPill status={m.regime} label={humanize(m.regime)} />
        {m.quartersCadence && m.quartersCadence !== "INSUFFICIENT_HISTORY" && (
          <StatusPill status={m.quartersCadence} label={humanize(m.quartersCadence)} className="text-[10px]" />
        )}
        {wc?.eligible && (
          <Tooltip>
            <TooltipTrigger asChild>
              <span><StatusPill status="INFLECTING_WATCH" label="Weakness watch" className="text-[10px]" /></span>
            </TooltipTrigger>
            <TooltipContent className="max-w-xs text-xs">Display-only watchlist (fundamentals intact in price weakness): {wc.context}</TooltipContent>
          </Tooltip>
        )}
      </div>
      {series.length > 0 && (
        <div className="flex flex-wrap gap-x-2 gap-y-0.5 font-mono text-[11px]">
          {series.map((q) => (
            <span key={q.periodEnd} title={`${q.periodEnd}: Rev ${fmtPct(q.revenueYoYPct, 0)} / PAT ${fmtPct(q.patYoYPct, 0)}`}>
              <span className="text-muted-foreground">{shortQuarter(q.periodEnd)} </span>
              <span className={pctTone(q.revenueYoYPct)}>{fmtPct(q.revenueYoYPct, 0)}</span>
            </span>
          ))}
        </div>
      )}
      {m.proofPoints[0] && (
        <div className="line-clamp-2 text-[11px] text-emerald-700 dark:text-emerald-300" title={m.proofPoints.join(" · ")}>
          {m.proofPoints[0]}
        </div>
      )}
      {!m.proofPoints[0] && m.cautions[0] && (
        <div className="line-clamp-2 text-[11px] text-amber-700 dark:text-amber-300" title={m.cautions.join(" · ")}>
          {m.cautions[0]}
        </div>
      )}
      {m.proofPoints[0] && m.cautions[0] && (
        <div className="line-clamp-1 text-[11px] text-muted-foreground" title={m.cautions.join(" · ")}>
          Watch: {m.cautions[0]}
        </div>
      )}
      {(exp || v) && (
        <div className="font-mono text-[11px] text-muted-foreground" title={exp?.guidedGrowthSummary ? `Guided: ${exp.guidedGrowthSummary}` : undefined}>
          {[
            exp?.deliveredRevYoYPct != null ? `Deliv ${fmtPct(exp.deliveredRevYoYPct, 0)}` : null,
            exp?.valuationFresh && exp.peRatio != null ? `P/E ${exp.peRatio.toFixed(1)}x` : (!exp?.valuationFresh && v?.peRatio != null ? `P/E ${v.peRatio.toFixed(1)}x (stale)` : null),
            exp?.impliedGrowthPct != null ? `Impl ${exp.impliedGrowthPct.toFixed(0)}%` : exp?.impliedGrowthStatus === "UNREACHABLE" ? "Impl >range" : null,
          ].filter(Boolean).join(" · ")}
        </div>
      )}
    </div>
  );
}

function MilestonesCell({ row }: { row: PortfolioRow }) {
  const ms = row.milestones;
  if (!ms || (!ms.latestChanged && !ms.nextExpected && !ms.provesNext)) {
    return <span className="text-xs text-muted-foreground">No tracked milestone yet</span>;
  }
  return (
    <div className="space-y-1 text-xs">
      {ms.latestChanged && (
        <div>
          <div className="flex flex-wrap items-center gap-1">
            <StatusPill status="INFLECTING_WATCH" label={humanize(ms.latestChanged.stage)} className="text-[10px]" />
            {ms.latestChanged.corroborations > 1 && (
              <span className="font-mono text-[10px] text-muted-foreground">{ms.latestChanged.corroborations} filings</span>
            )}
            {ms.latestChanged.sourceUrl && <SourceLink url={ms.latestChanged.sourceUrl} label="src" />}
          </div>
          <div className="mt-0.5 line-clamp-2 text-[11px]" title={ms.latestChanged.summary}>{ms.latestChanged.summary}</div>
        </div>
      )}
      {ms.nextExpected && (
        <div className="line-clamp-2 text-[11px] text-muted-foreground" title={ms.nextExpected}>
          <span className="font-medium text-foreground">Next:</span> {ms.nextExpected}
        </div>
      )}
      {ms.provesNext && (
        <div className="line-clamp-2 text-[11px] text-sky-700 dark:text-sky-300" title={ms.provesNext}>
          <span className="font-medium">Proves:</span> {ms.provesNext}
        </div>
      )}
    </div>
  );
}

function GuidanceCell({ row }: { row: PortfolioRow }) {
  const f = row.fulfilment;
  if (!f) return <span className="text-xs text-muted-foreground">not computed</span>;
  return (
    <div className="space-y-1">
      <StatusPill status={f.verdict} label={humanize(f.verdict)} />
      {f.items.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {f.items.map((i) => (
            <Tooltip key={`${i.kind}-${i.fy}`}>
              <TooltipTrigger asChild>
                <span><StatusPill status={i.status} label={`${humanize(i.kind)} ${i.status === "AHEAD" || i.status === "ON_TRACK" ? "✓" : ""}`.trim()} className="text-[10px]" /></span>
              </TooltipTrigger>
              <TooltipContent className="max-w-sm text-xs">{i.line}</TooltipContent>
            </Tooltip>
          ))}
        </div>
      )}
      {f.outlook && f.outlook !== "NO_NUMERIC_GROWTH_GUIDE" && <div className="text-[11px] text-muted-foreground">Outlook: {humanize(f.outlook)}</div>}
    </div>
  );
}

function DeliveryCell({ row }: { row: PortfolioRow }) {
  const d = row.delivery;
  const review = row.reviewedDeliverySummary;
  return (
    <div className="space-y-1">
      {review?.ledgerStatus === "AVAILABLE" && <div className="text-xs">
        {review.due ? `${review.met} met · ${review.missed} missed · ${review.unresolved} unresolved` : "No reviewed outcomes due"}
        {(review.pending > 0 || review.candidates > 0) && <div className="text-[11px] text-muted-foreground">
          {[review.pending ? `${review.pending} not due` : null, review.candidates ? `${review.candidates} to review` : null].filter(Boolean).join(" · ")}
        </div>}
      </div>}
      {d && <><StatusPill status={d.label} label={`Automated · ${d.label === "NO_NUMERIC_GUIDANCE_FOUND" ? "No comparable guide extracted" : humanize(d.label)}`} />
      <div className="text-[11px] text-muted-foreground">
        {d.judged ? `${d.met} met · ${d.partial} partial · ${d.missed} missed` : "no year-end verdict yet"}
        {d.judged ? ` · ${d.corroborated}/${d.judged} confirmed` : ""}
        {d.conflicts ? ` · ${d.conflicts} conflict` : ""}
      </div>
      {d.job && d.job.status !== "COMPLETE" && <div className="text-[11px] text-sky-700 dark:text-sky-300">reading history {d.job.documentsDone ?? 0}/{d.job.documentsTotal ?? "?"}</div>}</>}
      {!d && !review && <span className="text-xs text-muted-foreground">History unavailable</span>}
    </div>
  );
}

function reviewedDeliveryRate(row: PortfolioRow) {
  const review = row.reviewedDeliverySummary;
  return review && review.due >= 2 && review.unresolved === 0 ? review.met / review.due : -1;
}

export default function PortfolioPage() {
  const { data, isLoading, error, refetch, isFetching } = usePortfolio();
  const [q, setQ] = useState("");
  const [category, setCategory] = useState("all");
  const [verdict, setVerdict] = useState("all");
  const [momentumFilter, setMomentumFilter] = useState("all");
  const [sort, setSort] = useState<SortKey>("guidance");

  const rows = useMemo(() => {
    const list = (data?.stocks ?? []).filter((r) =>
      (category === "all" || r.category === category) &&
      (verdict === "all" || r.fulfilment?.verdict === verdict) &&
      (momentumFilter === "all" || r.momentum?.regime === momentumFilter) &&
      (!q || `${r.ticker} ${r.companyName}`.toLowerCase().includes(q.toLowerCase())));
    const by: Record<SortKey, (a: PortfolioRow, b: PortfolioRow) => number> = {
      guidance: (a, b) => rank(VERDICT_ORDER, a.fulfilment?.verdict) - rank(VERDICT_ORDER, b.fulfilment?.verdict),
      momentum: (a, b) => rank(MOMENTUM_ORDER, a.momentum?.regime) - rank(MOMENTUM_ORDER, b.momentum?.regime) || (b.market.m6ReturnPct ?? -Infinity) - (a.market.m6ReturnPct ?? -Infinity),
      m6: (a, b) => (b.market.m6ReturnPct ?? -Infinity) - (a.market.m6ReturnPct ?? -Infinity),
      delivery: (a, b) => reviewedDeliveryRate(b) - reviewedDeliveryRate(a) || rank(DELIVERY_ORDER, a.delivery?.label) - rank(DELIVERY_ORDER, b.delivery?.label),
      market: (a, b) => (b.market.latestReturnPct ?? -Infinity) - (a.market.latestReturnPct ?? -Infinity),
      ticker: (a, b) => a.ticker.localeCompare(b.ticker),
    };
    return [...list].sort((a, b) => by[sort](a, b) || a.ticker.localeCompare(b.ticker));
  }, [data, q, category, verdict, momentumFilter, sort]);

  return (
    <div>
      <PageHeader
        title="Portfolio"
        subtitle={<>Guidance this year, management's track record, results and market, one row per share. Provisional: guides are unreviewed extractions.{data?.cachedAt ? ` Computed ${fmtDate(data.cachedAt)} ${new Date(data.cachedAt).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" })}` : ""}{data?.refreshing ? " (refreshing…)" : ""}</>}
        right={<button type="button" onClick={() => void refetch()} className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground" aria-label="Refresh">
          <RefreshCw className={`h-3.5 w-3.5 ${isFetching ? "animate-spin" : ""}`} />Refresh</button>}
      />
      <div className="mb-3 flex flex-wrap gap-2">
        <Input placeholder="Search ticker or name" value={q} onChange={(e) => setQ(e.target.value)} className="h-8 w-48" aria-label="Search" />
        <Select value={category} onValueChange={setCategory}>
          <SelectTrigger className="h-8 w-36" aria-label="Category"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="all">All shares</SelectItem><SelectItem value="Core">Core</SelectItem><SelectItem value="Watchlist">Watchlist</SelectItem></SelectContent>
        </Select>
        <Select value={verdict} onValueChange={setVerdict}>
          <SelectTrigger className="h-8 w-56" aria-label="Guidance verdict"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Any guidance verdict</SelectItem>
            {VERDICT_ORDER.map((v) => <SelectItem key={v} value={v}>{humanize(v)}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={momentumFilter} onValueChange={setMomentumFilter}>
          <SelectTrigger className="h-8 w-52" aria-label="Momentum regime"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Any momentum regime</SelectItem>
            {MOMENTUM_ORDER.map((m) => <SelectItem key={m} value={m}>{humanize(m)}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={sort} onValueChange={(v) => setSort(v as SortKey)}>
          <SelectTrigger className="h-8 w-48" aria-label="Sort"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="guidance">Sort: guidance verdict</SelectItem>
            <SelectItem value="momentum">Sort: business momentum</SelectItem>
            <SelectItem value="m6">Sort: 6M return</SelectItem>
            <SelectItem value="delivery">Sort: track record</SelectItem>
            <SelectItem value="market">Sort: market since result</SelectItem>
            <SelectItem value="ticker">Sort: ticker</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {isLoading ? <Loading label="Building the portfolio view (first load can take ~30 s)" /> : error ? <ErrorState error={error} onRetry={() => void refetch()} /> : !rows.length ? <Empty>No shares match these filters.</Empty> : (
        <div className="overflow-x-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="min-w-[150px]">Share</TableHead>
                <TableHead className="min-w-[170px]">Latest result</TableHead>
                <TableHead className="min-w-[230px]">Momentum &amp; Expectations</TableHead>
                <TableHead className="min-w-[240px]">What changed / Proves next</TableHead>
                <TableHead className="min-w-[150px]">Thesis</TableHead>
                <TableHead className="min-w-[220px]">Guidance this year</TableHead>
                <TableHead className="min-w-[200px]">Management track record</TableHead>
                <TableHead className="min-w-[130px] text-right">6M / Since Q2</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.ticker} className="align-top">
                  <TableCell>
                    <Link to={`/stocks/${r.ticker}`} className="font-mono font-semibold text-primary hover:underline">{r.ticker}</Link>
                    <div className="max-w-[180px] truncate text-xs text-muted-foreground" title={r.companyName}>{r.companyName}</div>
                    <div className="text-[11px] text-muted-foreground">{r.category}{r.nextResultsDate ? ` · results ${fmtDate(r.nextResultsDate)}` : ""}</div>
                  </TableCell>
                  <TableCell>
                    {r.result ? (
                      <div className="space-y-0.5 text-xs">
                        <div className="text-muted-foreground">{fmtDate(r.result.periodEnd)} <SourceLink url={r.result.url} label="filing" /></div>
                        <div>Revenue <span className={pctTone(r.result.revenueYoYPct)}>{fmtPct(r.result.revenueYoYPct)}</span></div>
                        <div>{r.result.patBasis === "OWNERS" ? "Owner PAT" : r.result.patBasis === "GROUP" ? "Group PAT" : "Reported PAT"}{" "}
                          <span className={pctTone(r.result.patYoYPct)}>{fmtPct(r.result.patYoYPct)}</span> <SourceLink url={r.result.patSourceUrl} />{" "}
                          {r.result.patComparisonSourceUrl !== r.result.patSourceUrl && <SourceLink url={r.result.patComparisonSourceUrl} label="prior" />}</div>
                      </div>
                    ) : <span className="text-xs text-muted-foreground">no source-matched consolidated result</span>}
                  </TableCell>
                  <TableCell><MomentumCell row={r} /></TableCell>
                  <TableCell><MilestonesCell row={r} /></TableCell>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1">
                      <StatusPill status={r.thesisStatus} />
                      {r.thesisProvisional && <StatusPill status="PROVISIONAL" label="Provisional" className="text-[10px]" />}
                    </div>
                    {r.resultScore.sourceMatched !== null && r.resultScore.sourceMatched !== undefined && (
                      <div className="mt-1 text-[11px] text-muted-foreground">result score {r.resultScore.sourceMatched}/10{r.resultScore.strongScreen ? " · strong" : ""}</div>
                    )}
                  </TableCell>
                  <TableCell><GuidanceCell row={r} /></TableCell>
                  <TableCell><DeliveryCell row={r} /></TableCell>
                  <TableCell className="text-right">
                    <div className={`font-mono text-sm font-semibold ${pctTone(r.market.m6ReturnPct ?? r.market.latestReturnPct)}`}>
                      {r.market.m6ReturnPct != null ? `${fmtPct(r.market.m6ReturnPct)} 6M` : fmtPct(r.market.latestReturnPct)}
                    </div>
                    {r.market.m6ExcessReturnPp != null && (
                      <div className="text-[11px] text-muted-foreground">6M vs idx {fmtPct(r.market.m6ExcessReturnPp)}</div>
                    )}
                    <div className="font-mono text-[11px] text-muted-foreground">
                      {[r.market.m1ReturnPct != null ? `1M ${fmtPct(r.market.m1ReturnPct)}` : null,
                        r.market.latestReturnPct != null ? `Q2 ${fmtPct(r.market.latestReturnPct)}` : null].filter(Boolean).join(" · ")}
                    </div>
                    {r.market.intradayRelease && <div className="text-[10px] text-amber-700 dark:text-amber-300">intraday bar</div>}
                    {r.market.historyGapDate && <div className="text-xs text-muted-foreground">Missing {fmtDate(r.market.historyGapDate)} close</div>}
                    {r.market.d5ExcessReturnPp !== null && r.market.d5ExcessReturnPp !== undefined && (
                      <div className="text-[11px] text-muted-foreground">D5 vs index {fmtPct(r.market.d5ExcessReturnPp)}</div>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      <p className="mt-3 text-xs text-muted-foreground">
        Guidance this year: the latest full-year guide paced on the half-year or nine-month statement. Track record: original guides judged on the filed full-year statement; "confirmed" means the next year's filing reprints the same figure. A price move is shown for context and never upgrades a verdict.
      </p>
    </div>
  );
}
