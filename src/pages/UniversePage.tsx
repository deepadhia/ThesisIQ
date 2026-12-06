import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { usePortfolio, useSystem, useUpdateStock, type PortfolioRow, type StockPatch } from "@/api/dashboard";
import { apiFetch } from "@/lib/apiFetch";
import { Empty, ErrorState, Loading, PageHeader, StatusPill, fmtDate } from "@/components/dashboard/primitives";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogDescription } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

type SearchRow = { id: number; company_name: string; screener_slug: string; ticker_hint: string };

function AddShareDialog() {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState(""), [debounced, setDebounced] = useState("");
  const [form, setForm] = useState({ company_name: "", ticker: "", bse_scrip_code: "", screener_slug: "", sector: "", category: "Watchlist" });
  const [saving, setSaving] = useState(false);
  useEffect(() => { const t = setTimeout(() => setDebounced(q.trim()), 350); return () => clearTimeout(t); }, [q]);
  const search = useQuery({
    queryKey: ["market", "search", debounced], enabled: debounced.length >= 2,
    queryFn: async () => { const r = await apiFetch(`/api/market/stock-search?q=${encodeURIComponent(debounced)}`); if (!r.ok) throw new Error("Search failed"); return (await r.json()).results as SearchRow[]; },
  });
  const pick = async (row: SearchRow) => {
    setQ("");
    setForm((f) => ({ ...f, company_name: row.company_name, ticker: row.ticker_hint || f.ticker, screener_slug: row.screener_slug, bse_scrip_code: /^\d{6}$/.test(row.screener_slug) ? row.screener_slug : f.bse_scrip_code }));
    try {
      const d = await (await apiFetch(`/api/market/stock-enrich?slug=${encodeURIComponent(row.screener_slug)}`)).json();
      setForm((f) => ({ ...f, ticker: d.ticker || f.ticker, company_name: d.company_name || f.company_name, sector: d.sector || f.sector }));
    } catch { /* keep the search values */ }
  };
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.company_name.trim() || !/^[A-Z0-9&.-]{1,20}$/.test(form.ticker.trim().toUpperCase())) { toast.error("Company name and a valid NSE ticker are required"); return; }
    if (form.bse_scrip_code && !/^\d{6}$/.test(form.bse_scrip_code)) { toast.error("BSE code must be 6 digits"); return; }
    setSaving(true);
    try {
      const res = await apiFetch("/api/stocks", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...form, ticker: form.ticker.trim().toUpperCase(), bse_scrip_code: form.bse_scrip_code || null, sector: form.sector || null }) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `Could not add (${res.status})`);
      toast.success(`${form.ticker.toUpperCase()} saved and queued for durable onboarding (8Q XBRL, prices, Reg 31, 2Y filings; Telegram stays silent).`);
      setOpen(false);
      setForm({ company_name: "", ticker: "", bse_scrip_code: "", screener_slug: "", sector: "", category: "Watchlist" });
      void qc.invalidateQueries({ queryKey: ["dashboard"] });
    } catch (err) { toast.error(err instanceof Error ? err.message : "Could not add"); }
    finally { setSaving(false); }
  };
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button size="sm"><Plus className="mr-1 h-4 w-4" />Add share</Button></DialogTrigger>
      <DialogContent className="max-w-lg">
        <DialogHeader><DialogTitle>Add a share</DialogTitle><DialogDescription>Search, check the codes, add. Saved atomically with a durable backfill job; 8Q XBRL, adjusted prices, Reg 31 ownership, 2Y filings, and /review candidates run on Oracle with zero Telegram noise.</DialogDescription></DialogHeader>
        <div className="space-y-2">
          <Input placeholder="Search company (Screener)" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search company" />
          {search.data && search.data.length > 0 && (
            <ul className="max-h-40 overflow-auto rounded border text-sm">{search.data.slice(0, 8).map((r) => (
              <li key={r.id}><button type="button" className="w-full px-2 py-1 text-left hover:bg-muted" onClick={() => void pick(r)}>{r.company_name} <span className="text-xs text-muted-foreground">{r.ticker_hint}</span></button></li>
            ))}</ul>
          )}
        </div>
        <form onSubmit={submit} className="grid grid-cols-2 gap-3">
          <div className="col-span-2"><Label htmlFor="cn">Company name</Label><Input id="cn" value={form.company_name} onChange={(e) => setForm({ ...form, company_name: e.target.value })} required /></div>
          <div><Label htmlFor="tk">NSE ticker</Label><Input id="tk" value={form.ticker} onChange={(e) => setForm({ ...form, ticker: e.target.value.toUpperCase() })} required /></div>
          <div><Label htmlFor="bse">BSE code</Label><Input id="bse" value={form.bse_scrip_code} onChange={(e) => setForm({ ...form, bse_scrip_code: e.target.value })} placeholder="6 digits" /></div>
          <div><Label htmlFor="sec">Sector</Label><Input id="sec" value={form.sector} onChange={(e) => setForm({ ...form, sector: e.target.value })} /></div>
          <div><Label>Category</Label>
            <Select value={form.category} onValueChange={(v) => setForm({ ...form, category: v })}><SelectTrigger aria-label="Category"><SelectValue /></SelectTrigger>
              <SelectContent><SelectItem value="Core">Core</SelectItem><SelectItem value="Watchlist">Watchlist</SelectItem></SelectContent></Select></div>
          <div className="col-span-2 flex justify-end"><Button type="submit" disabled={saving}>{saving ? "Adding…" : "Add share"}</Button></div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function EditRow({ row, onDone }: { row: PortfolioRow & { nse?: string | null; bse?: string | null }; onDone: () => void }) {
  const update = useUpdateStock();
  const [patch, setPatch] = useState<StockPatch>({ next_results_date: row.nextResultsDate ?? null, category: (row.category as StockPatch["category"]) ?? "Watchlist" });
  return (
    <div className="flex flex-wrap items-end gap-2">
      <div><Label className="text-xs">Next results</Label><Input type="date" className="h-8 w-40" value={patch.next_results_date ?? ""} onChange={(e) => setPatch({ ...patch, next_results_date: e.target.value || null })} /></div>
      <div><Label className="text-xs">BSE code</Label><Input className="h-8 w-28" placeholder="6 digits" onChange={(e) => setPatch({ ...patch, bse_scrip_code: e.target.value || null })} /></div>
      <div><Label className="text-xs">Category</Label>
        <Select value={patch.category} onValueChange={(v) => setPatch({ ...patch, category: v as StockPatch["category"] })}><SelectTrigger className="h-8 w-32" aria-label="Category"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="Core">Core</SelectItem><SelectItem value="Watchlist">Watchlist</SelectItem><SelectItem value="Starter">Starter (not scanned)</SelectItem></SelectContent></Select></div>
      <Button size="sm" disabled={update.isPending || !row.stockId} onClick={() => update.mutate({ id: row.stockId!, patch: Object.fromEntries(Object.entries(patch).filter(([k, v]) => !(k === "bse_scrip_code" && !v))) as StockPatch },
        { onSuccess: () => { toast.success(`${row.ticker} updated`); onDone(); }, onError: (e) => toast.error(e.message) })}>Save</Button>
      <Button size="sm" variant="ghost" onClick={onDone}>Cancel</Button>
    </div>
  );
}

export default function UniversePage() {
  const portfolio = usePortfolio();
  const system = useSystem();
  const [editing, setEditing] = useState<string | null>(null);
  const jobs = useMemo(() => new Map((system.data?.guidanceBackfill ?? []).map((j) => [j.ticker, j])), [system.data]);
  return (
    <div>
      <PageHeader title="Universe" subtitle="The shares the scanner tracks. Core and Watchlist are scanned; Starter is kept but not scanned." right={<AddShareDialog />} />
      {portfolio.isLoading ? <Loading /> : portfolio.error ? <ErrorState error={portfolio.error} onRetry={() => void portfolio.refetch()} /> : !portfolio.data?.stocks.length ? <Empty>No tracked shares.</Empty> : (
        <div className="overflow-x-auto rounded-md border">
          <Table>
            <TableHeader><TableRow><TableHead>Share</TableHead><TableHead>Category</TableHead><TableHead>Next results</TableHead><TableHead>History backfill</TableHead><TableHead /></TableRow></TableHeader>
            <TableBody>{portfolio.data.stocks.map((r) => {
              const j = jobs.get(r.ticker);
              return (
                <TableRow key={r.ticker} className="align-top">
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Link to={`/stocks/${r.ticker}`} className="font-mono font-semibold text-primary hover:underline">{r.ticker}</Link>
                      {r.thesisProvisional && <StatusPill status="PROVISIONAL" label="Provisional" />}
                    </div>
                    <div className="text-xs text-muted-foreground">{r.companyName}</div>
                  </TableCell>
                  <TableCell className="text-sm">{r.category}</TableCell>
                  <TableCell className="text-sm">{fmtDate(r.nextResultsDate)}</TableCell>
                  <TableCell>{j ? (
                    <div className="space-y-1">
                      <div className="flex items-center gap-1.5">
                        <StatusPill status={j.status} />
                        <span className="font-mono text-[11px] text-muted-foreground">{j.documentsDone ?? 0}/{j.documentsTotal ?? "?"} docs</span>
                      </div>
                      <div className="flex flex-wrap gap-1.5 font-mono text-[10px] text-muted-foreground">
                        <span className={j.xbrlSyncedAt ? "text-emerald-700 dark:text-emerald-400" : ""}>{j.xbrlSyncedAt ? `✓XBRL(${j.xbrlQuarters ?? 0})` : "·XBRL"}</span>
                        <span className={j.priceSyncedAt ? "text-emerald-700 dark:text-emerald-400" : ""}>{j.priceSyncedAt ? "✓Price" : "·Price"}</span>
                        <span className={j.ownershipSyncedAt ? "text-emerald-700 dark:text-emerald-400" : ""}>{j.ownershipSyncedAt ? `✓Reg31(${j.ownershipQuarters ?? 0})` : "·Reg31"}</span>
                        <span className={j.candidatesSyncedAt ? "text-emerald-700 dark:text-emerald-400" : ""}>{j.candidatesSyncedAt ? `✓Rev(${j.candidatesCount ?? 0})` : "·Rev"}</span>
                      </div>
                    </div>
                  ) : <span className="text-xs text-muted-foreground">queued for onboarding</span>}</TableCell>
                  <TableCell className="min-w-[120px]">{editing === r.ticker ? <EditRow row={r} onDone={() => setEditing(null)} /> : <Button size="sm" variant="outline" onClick={() => setEditing(r.ticker)}>Edit</Button>}</TableCell>
                </TableRow>
              );
            })}</TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
