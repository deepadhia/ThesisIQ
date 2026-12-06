import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Check, RefreshCw, X } from "lucide-react";
import { toast } from "sonner";
import { useReviewQueue, useSubmitGuidanceReview, type ReviewCandidate } from "@/api/dashboard";
import { Empty, ErrorState, Loading, PageHeader, SourceLink, StatusPill, fmtDate, humanize } from "@/components/dashboard/primitives";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

function formatTarget(c: ReviewCandidate) {
  const unit = c.unit === "PERCENT" ? "%" : c.unit === "INR_CR" ? " Cr" : c.unit ? ` ${c.unit}` : "";
  const cmp = c.comparison ? `${c.comparison.toLowerCase()} ` : "";
  if (c.targetLow != null && c.targetHigh != null && c.targetLow !== c.targetHigh) {
    return `${cmp}${c.targetLow}–${c.targetHigh}${unit}`;
  }
  if (c.targetLow != null) return `${cmp}${c.targetLow}${unit}`;
  if (c.targetHigh != null) return `${cmp}${c.targetHigh}${unit}`;
  return "—";
}

export default function GuidanceReviewPage() {
  const { data, isLoading, error, refetch, isFetching } = useReviewQueue();
  const submit = useSubmitGuidanceReview();
  const [ticker, setTicker] = useState("ALL");
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState<Record<string, boolean>>({});

  const allCandidates = data?.candidates ?? [];
  const tickerCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of allCandidates) counts.set(c.ticker, (counts.get(c.ticker) ?? 0) + 1);
    return Array.from(counts.entries()).sort((a, b) => a[0].localeCompare(b[0]));
  }, [allCandidates]);

  const rows = useMemo(() => {
    const query = q.trim().toLowerCase();
    return allCandidates.filter((c) => {
      if (ticker !== "ALL" && c.ticker !== ticker) return false;
      if (!query) return true;
      return `${c.ticker} ${c.metricKey} ${c.targetPeriod} ${c.sourceQuote} ${c.businessScope ?? ""}`.toLowerCase().includes(query);
    });
  }, [allCandidates, ticker, q]);

  const selectedRows = useMemo(() => rows.filter((c) => selected[c.id]), [rows, selected]);
  const allVisibleSelected = rows.length > 0 && selectedRows.length === rows.length;

  const toggleAllVisible = () => {
    setSelected((prev) => {
      const next = { ...prev };
      for (const r of rows) {
        if (allVisibleSelected) delete next[r.id];
        else next[r.id] = true;
      }
      return next;
    });
  };

  const applyDecision = async (items: ReviewCandidate[], decision: "REVIEWED" | "REJECTED") => {
    if (!items.length) return;
    try {
      let total = 0;
      for (let i = 0; i < items.length; i += 100) {
        const batch = items.slice(i, i + 100).map((c) => ({
          kind: "CLAIM" as const,
          id: c.id,
          decision,
          expectedHash: c.claimIdentitySha256,
        }));
        const res = await submit.mutateAsync(batch);
        total += res.reviewed;
      }
      setSelected((prev) => {
        const next = { ...prev };
        for (const item of items) delete next[item.id];
        return next;
      });
      toast.success(`${total} claim${total === 1 ? "" : "s"} marked ${decision}`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not save review decision");
    }
  };

  return (
    <div>
      <PageHeader
        title="Guidance review queue"
        subtitle={<>Verify extracted management guidance quotes against the source filing before locking official reviewed track records. {allCandidates.length} pending candidate{allCandidates.length === 1 ? "" : "s"} across {tickerCounts.length} share{tickerCounts.length === 1 ? "" : "s"}.</>}
        right={
          <button type="button" onClick={() => void refetch()} className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground" aria-label="Refresh">
            <RefreshCw className={`h-3.5 w-3.5 ${isFetching ? "animate-spin" : ""}`} />Refresh
          </button>
        }
      />

      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Input placeholder="Search quote, metric, FY..." value={q} onChange={(e) => setQ(e.target.value)} className="h-8 w-56" aria-label="Search review queue" />
          <Select value={ticker} onValueChange={setTicker}>
            <SelectTrigger className="h-8 w-48" aria-label="Ticker filter"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="ALL">All tickers ({allCandidates.length})</SelectItem>
              {tickerCounts.map(([t, count]) => (
                <SelectItem key={t} value={t}>{t} ({count})</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground">{selectedRows.length} selected</span>
          <Button
            size="sm"
            variant="default"
            disabled={!selectedRows.length || submit.isPending}
            onClick={() => void applyDecision(selectedRows, "REVIEWED")}
          >
            <Check className="mr-1 h-3.5 w-3.5" />Approve selected
          </Button>
          <Button
            size="sm"
            variant="destructive"
            disabled={!selectedRows.length || submit.isPending}
            onClick={() => void applyDecision(selectedRows, "REJECTED")}
          >
            <X className="mr-1 h-3.5 w-3.5" />Reject selected
          </Button>
        </div>
      </div>

      {isLoading ? <Loading label="Loading guidance review queue" /> : error ? <ErrorState error={error} onRetry={() => void refetch()} /> : !rows.length ? (
        <Empty>{allCandidates.length ? "No candidate claims match this filter." : "No pending candidate claims left to review."}</Empty>
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-10">
                  <Checkbox checked={allVisibleSelected} onCheckedChange={toggleAllVisible} aria-label="Select all visible" />
                </TableHead>
                <TableHead className="min-w-[110px]">Share</TableHead>
                <TableHead className="min-w-[150px]">Metric & target</TableHead>
                <TableHead className="min-w-[360px]">Source quote & filing</TableHead>
                <TableHead className="min-w-[160px] text-right">Decision</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((c) => (
                <TableRow key={c.id} className="align-top">
                  <TableCell>
                    <Checkbox
                      checked={Boolean(selected[c.id])}
                      onCheckedChange={(checked) => setSelected((prev) => ({ ...prev, [c.id]: Boolean(checked) }))}
                      aria-label={`Select ${c.ticker} ${c.metricKey}`}
                    />
                  </TableCell>
                  <TableCell>
                    <Link to={`/stocks/${c.ticker}`} className="font-mono font-semibold text-primary hover:underline">{c.ticker}</Link>
                    <div className="mt-0.5 text-[11px] text-muted-foreground">{fmtDate(c.filingDate)}</div>
                    <div className="mt-1"><StatusPill status={c.reviewStatus} /></div>
                  </TableCell>
                  <TableCell className="space-y-0.5 text-xs">
                    <div className="font-medium">{humanize(c.metricKey)}</div>
                    <div className="font-mono">{c.targetPeriod} · {formatTarget(c)}</div>
                    <div className="text-[11px] text-muted-foreground">
                      {[humanize(c.modality), c.accountingScope?.toLowerCase(), c.businessScope].filter(Boolean).join(" · ")}
                    </div>
                  </TableCell>
                  <TableCell className="text-xs">
                    <p className="whitespace-pre-wrap leading-relaxed">“{c.sourceQuote}”</p>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
                      {c.speakerRole && <span>Speaker: {humanize(c.speakerRole)}</span>}
                      <SourceLink url={c.sourceUrl} label="filing PDF" />
                    </div>
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="inline-flex items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={submit.isPending}
                        onClick={() => void applyDecision([c], "REVIEWED")}
                      >
                        <Check className="mr-1 h-3 w-3 text-emerald-600" />Approve
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={submit.isPending}
                        onClick={() => void applyDecision([c], "REJECTED")}
                      >
                        <X className="mr-1 h-3 w-3 text-red-600" />Reject
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
