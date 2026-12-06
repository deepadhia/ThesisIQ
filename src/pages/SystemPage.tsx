import { Link } from "react-router-dom";
import { useSystem } from "@/api/dashboard";
import { Empty, ErrorState, Loading, PageHeader, StatusPill, fmtDate, humanize } from "@/components/dashboard/primitives";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

const ago = (iso?: string | null) => {
  if (!iso) return "never";
  const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (!Number.isFinite(mins)) return iso;
  return mins < 60 ? `${mins} min ago` : mins < 2880 ? `${Math.round(mins / 60)} h ago` : `${Math.round(mins / 1440)} days ago`;
};

export default function SystemPage() {
  const { data, isLoading, error, refetch } = useSystem();
  if (isLoading) return <Loading label="Checking the pipeline" />;
  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;
  const s = data!;
  const totalDone = s.guidanceBackfill.reduce((a, j) => a + (j.documentsDone ?? 0), 0);
  const totalAll = s.guidanceBackfill.reduce((a, j) => a + (j.documentsTotal ?? 0), 0);
  return (
    <div>
      <PageHeader title="System" subtitle={`Pipeline health, AI providers and the guidance history backfill. Checked ${ago(s.checkedAt)}; refreshes every minute.`} />
      <div className="mb-4 grid gap-4 md:grid-cols-3">
        <Card><CardHeader className="pb-2"><CardTitle className="text-sm">Self-audit</CardTitle></CardHeader><CardContent className="text-sm">
          {s.findings.length ? <ul className="space-y-2">{s.findings.map((f) => (
            <li key={f.code}><StatusPill status={f.level === "critical" ? "MISSED" : "STRETCH"} label={humanize(f.code)} /><p className="mt-1 text-xs text-muted-foreground">{f.text}</p></li>
          ))}</ul> : <StatusPill status="COMPLETE" label="No problems found" />}
        </CardContent></Card>
        <Card><CardHeader className="pb-2"><CardTitle className="text-sm">Filing pipeline</CardTitle></CardHeader><CardContent className="space-y-1 text-sm">
          <div>Scanner lease: {ago(s.scanner.lease?.updatedAt)}</div>
          <div>Open filings (30 d): {Object.keys(s.pipeline.open).length ? Object.entries(s.pipeline.open).map(([k, v]) => `${humanize(k)} ${v}`).join(", ") : "none"}</div>
          <div>Parked alerts: {s.pipeline.parkedAlerts} · stuck: {s.pipeline.stuck} · board backlog: {s.pipeline.boardBacklog}</div>
          <div>Allocation gate: {s.pipeline.gateEnabled ? "on" : <span className="text-amber-600">off</span>}</div>
          <Link to="/alerts" className="text-xs text-primary hover:underline">See alerts</Link>
        </CardContent></Card>
        <Card><CardHeader className="pb-2"><CardTitle className="text-sm">AI providers</CardTitle></CardHeader><CardContent className="space-y-1 text-sm">
          <div>Model list refreshed {ago(s.ai.registryRefreshedAt)}</div>
          {Object.entries(s.ai.providers).map(([p, models]) => <div key={p} className="text-xs"><span className="font-mono">{p}</span>: {models.length ? models.join(", ") : "none working"}</div>)}
          {s.ai.billingCooldowns.length > 0 && <div className="text-xs text-amber-700 dark:text-amber-300">Switched off for billing: {s.ai.billingCooldowns.map((c) => `${c.provider} until ${new Date(c.until).toLocaleTimeString("en-IN")}`).join(", ")}</div>}
        </CardContent></Card>
      </div>
      <Card>
        <CardHeader className="pb-2"><CardTitle className="text-sm">Guidance history backfill (2 years per share, nightly 00:30–07:00 IST)</CardTitle></CardHeader>
        <CardContent>
          {!s.guidanceBackfill.length ? <Empty>No backfill jobs yet.</Empty> : (
            <>
              <div className="mb-3 flex items-center gap-3 text-sm"><Progress value={totalAll ? (100 * totalDone) / totalAll : 0} className="h-2 w-64" /><span>{totalDone} of {totalAll} filings handled</span></div>
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader><TableRow><TableHead>Share</TableHead><TableHead>Status</TableHead><TableHead>Filings</TableHead><TableHead>Stages (XBRL · Price · SHP · Rev)</TableHead><TableHead>Retrying</TableHead><TableHead>Last run</TableHead><TableHead>Last error</TableHead></TableRow></TableHeader>
                  <TableBody>{s.guidanceBackfill.map((j) => (
                    <TableRow key={j.ticker}>
                      <TableCell><Link to={`/stocks/${j.ticker}`} className="font-mono text-primary hover:underline">{j.ticker}</Link></TableCell>
                      <TableCell><div className="flex items-center gap-1"><StatusPill status={j.status} />{j.thesisProvisional && <StatusPill status="PROVISIONAL" />}</div></TableCell>
                      <TableCell className="font-mono text-xs">{j.documentsDone ?? 0}/{j.documentsTotal ?? "?"}</TableCell>
                      <TableCell className="font-mono text-[11px] text-muted-foreground">
                        {[
                          j.xbrlSyncedAt ? `✓XBRL(${j.xbrlQuarters ?? 0})` : "·XBRL",
                          j.priceSyncedAt ? "✓Price" : "·Price",
                          j.ownershipSyncedAt ? `✓SHP(${j.ownershipQuarters ?? 0})` : "·SHP",
                          j.candidatesSyncedAt ? `✓Rev(${j.candidatesCount ?? 0})` : "·Rev",
                        ].join(" · ")}
                      </TableCell>
                      <TableCell className="font-mono text-xs">{j.retrying ?? 0}</TableCell>
                      <TableCell className="text-xs">{ago(j.lastRunAt)}</TableCell>
                      <TableCell className="max-w-xs truncate text-xs text-red-700 dark:text-red-400" title={j.lastError ?? ""}>{j.lastError ?? ""}</TableCell>
                    </TableRow>
                  ))}</TableBody>
                </Table>
              </div>
              <p className="mt-2 text-[11px] text-muted-foreground">Filings ingested: {fmtDate(s.guidanceBackfill.find((j) => j.filingsIngestedAt)?.filingsIngestedAt)}. A newly added share gets its 2-year filings and history automatically on the next nightly run.</p>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
