import { useState } from "react";
import { Link } from "react-router-dom";
import { useAlerts } from "@/api/dashboard";
import { Empty, ErrorState, Loading, PageHeader, SourceLink, StatusPill, fmtDate, humanize } from "@/components/dashboard/primitives";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

const EXPLAIN: Record<string, string> = {
  SENT: "Delivered to Telegram.",
  PARKED_RETRYING: "Telegram delivery failed; retried on every scan until it goes through.",
  ON_EVENING_BOARD: "Not urgent for allocation: listed on the end-of-day board instead of a push.",
  WAITING_FOR_DIGEST: "Held to be combined with the related call or deck into one message.",
  FOLDED_INTO_DIGEST: "Covered by another message about the same event.",
  PROCESSING: "Being read and judged.",
  NEEDS_REVIEW: "Could not be read after retries; a failure alert was sent.",
  FAILED_RETRYING: "Failed; will be retried.",
  FOREIGN_SET_ASIDE: "Another company's filing returned by the exchange feed; set aside.",
  NO_ALERT: "Routine filing; no alert needed.",
};

export default function AlertsPage() {
  const [days, setDays] = useState(14);
  const [state, setState] = useState("all");
  const { data, isLoading, error, refetch } = useAlerts(days);
  const alerts = (data?.alerts ?? []).filter((a) => state === "all" || a.alertState === state);
  return (
    <div>
      <PageHeader title="Alerts" subtitle="What the scanner sent, held or is still working on, and why." right={
        <div className="flex gap-2">
          <Select value={String(days)} onValueChange={(v) => setDays(Number(v))}>
            <SelectTrigger className="h-8 w-32" aria-label="Period"><SelectValue /></SelectTrigger>
            <SelectContent>{[3, 7, 14, 30, 90].map((d) => <SelectItem key={d} value={String(d)}>Last {d} days</SelectItem>)}</SelectContent>
          </Select>
          <Select value={state} onValueChange={setState}>
            <SelectTrigger className="h-8 w-48" aria-label="State"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">Every state</SelectItem>
              {Object.keys(data?.counts ?? {}).map((s) => <SelectItem key={s} value={s}>{humanize(s)} ({data?.counts[s]})</SelectItem>)}
            </SelectContent>
          </Select>
        </div>} />
      {data && (
        <div className="mb-3 flex flex-wrap gap-2">
          {Object.entries(data.counts).map(([s, c]) => <StatusPill key={s} status={s} label={`${humanize(s)}: ${c}`} />)}
        </div>
      )}
      {isLoading ? <Loading /> : error ? <ErrorState error={error} onRetry={() => void refetch()} /> : !alerts.length ? <Empty>Nothing in this period.</Empty> : (
        <ul className="divide-y rounded-md border">
          {alerts.map((a) => (
            <li key={a.id} className="p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs text-muted-foreground">{fmtDate(a.filedAt)}</span>
                <Link to={`/stocks/${a.ticker}`} className="font-mono font-semibold text-primary hover:underline">{a.ticker}</Link>
                <StatusPill status={a.alertState} />
                {a.stance && <StatusPill label={`${a.stance}${a.conviction ? ` ${a.conviction}/10` : ""}`} />}
                <span className="text-sm">{a.title}</span>
                <SourceLink url={a.url} label="pdf" />
              </div>
              <p className="mt-1 text-xs text-muted-foreground">{EXPLAIN[a.alertState] ?? ""}{a.boardReason ? ` Reason: ${a.boardReason}` : ""}</p>
              {a.verdictSummary && <p className="mt-1 text-xs">{a.verdictSummary}</p>}
              {a.error && a.alertState !== "SENT" && <p className="mt-1 text-xs text-red-700 dark:text-red-400">{a.error}</p>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
