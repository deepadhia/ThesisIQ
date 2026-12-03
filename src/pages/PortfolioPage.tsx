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
const DELIVERY_ORDER = ["DELIVERS_ON_GUIDANCE", "ONE_GUIDE_JUDGED_MET", "MIXED_DELIVERY", "ONE_GUIDE_JUDGED_PARTIAL", "ONLY_MID_YEAR_GUIDES_JUDGED", "NO_FULL_YEAR_GUIDE_JUDGED_YET",
  "ONE_GUIDE_JUDGED_MISSED", "PROMISES_MORE_THAN_DELIVERS", "NO_NUMERIC_GUIDANCE_FOUND"];
type SortKey = "guidance" | "delivery" | "market" | "ticker";

const rank = (list: string[], v?: string | null) => { const i = list.indexOf(v || ""); return i < 0 ? list.length : i; };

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
  const [sort, setSort] = useState<SortKey>("guidance");

  const rows = useMemo(() => {
    const list = (data?.stocks ?? []).filter((r) =>
      (category === "all" || r.category === category) &&
      (verdict === "all" || r.fulfilment?.verdict === verdict) &&
      (!q || `${r.ticker} ${r.companyName}`.toLowerCase().includes(q.toLowerCase())));
    const by: Record<SortKey, (a: PortfolioRow, b: PortfolioRow) => number> = {
      guidance: (a, b) => rank(VERDICT_ORDER, a.fulfilment?.verdict) - rank(VERDICT_ORDER, b.fulfilment?.verdict),
      delivery: (a, b) => reviewedDeliveryRate(b) - reviewedDeliveryRate(a) || rank(DELIVERY_ORDER, a.delivery?.label) - rank(DELIVERY_ORDER, b.delivery?.label),
      market: (a, b) => (b.market.latestReturnPct ?? -Infinity) - (a.market.latestReturnPct ?? -Infinity),
      ticker: (a, b) => a.ticker.localeCompare(b.ticker),
    };
    return [...list].sort((a, b) => by[sort](a, b) || a.ticker.localeCompare(b.ticker));
  }, [data, q, category, verdict, sort]);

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
        <Select value={sort} onValueChange={(v) => setSort(v as SortKey)}>
          <SelectTrigger className="h-8 w-48" aria-label="Sort"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="guidance">Sort: guidance verdict</SelectItem>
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
                <TableHead className="min-w-[150px]">Thesis</TableHead>
                <TableHead className="min-w-[220px]">Guidance this year</TableHead>
                <TableHead className="min-w-[200px]">Management track record</TableHead>
                <TableHead className="min-w-[110px] text-right">Since result</TableHead>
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
                  <TableCell>
                    <StatusPill status={r.thesisStatus} />
                    {r.resultScore.sourceMatched !== null && r.resultScore.sourceMatched !== undefined && (
                      <div className="mt-1 text-[11px] text-muted-foreground">result score {r.resultScore.sourceMatched}/10{r.resultScore.strongScreen ? " · strong" : ""}</div>
                    )}
                  </TableCell>
                  <TableCell><GuidanceCell row={r} /></TableCell>
                  <TableCell><DeliveryCell row={r} /></TableCell>
                  <TableCell className="text-right">
                    <div className={`font-mono text-sm ${pctTone(r.market.latestReturnPct)}`}>{fmtPct(r.market.latestReturnPct)}</div>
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
