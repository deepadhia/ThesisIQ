import { useEffect, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { ArrowLeft } from "lucide-react";
import { useFilings, useIssuerTranscripts, useShare, useStatements, useUpdateStock, type ShareDetail, type Track } from "@/api/dashboard";
import { Empty, ErrorState, Loading, SourceLink, StatusPill, fmtCr, fmtDate, fmtPct, humanize, pctTone } from "@/components/dashboard/primitives";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "sonner";

const Section = ({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) => (
  <Card className="mb-4"><CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2"><CardTitle className="text-sm font-semibold">{title}</CardTitle>{right}</CardHeader><CardContent className="text-sm">{children}</CardContent></Card>
);

function ThesisEditor({ share }: { share: ShareDetail }) {
  const [text, setText] = useState(share.investmentThesis ?? "");
  useEffect(() => setText(share.investmentThesis ?? ""), [share.investmentThesis]);
  const update = useUpdateStock();
  const dirty = text !== (share.investmentThesis ?? "");
  return (
    <div className="space-y-2">
      <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={6} placeholder="Why you own this share, and what would prove you wrong." aria-label="Investment thesis" />
      <Button size="sm" disabled={!dirty || update.isPending || !share.stockId}
        onClick={() => update.mutate({ id: share.stockId!, patch: { investment_thesis: text || null } },
          { onSuccess: () => toast.success("Thesis saved"), onError: (e) => toast.error(e.message) })}>
        {update.isPending ? "Saving…" : "Save thesis"}
      </Button>
    </div>
  );
}

function SummaryTab({ share }: { share: ShareDetail }) {
  const m = share.momentum;
  const v = share.valuation;
  return (
    <>
      {m && (
        <Section
          title="Business momentum & 5–6M attribution"
          right={
            <div className="flex flex-wrap items-center gap-1.5">
              <StatusPill status={m.regime} />
              {m.quartersCadence && m.quartersCadence !== "INSUFFICIENT_HISTORY" && (
                <StatusPill status={m.quartersCadence} />
              )}
            </div>
          }
        >
          <div className="space-y-3">
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded border p-2">
                <div className="text-[11px] text-muted-foreground">6M return (vs Nifty 500)</div>
                <div className={`font-mono text-sm font-semibold ${pctTone(share.market.m6ReturnPct)}`}>
                  {fmtPct(share.market.m6ReturnPct)}
                  {share.market.m6ExcessReturnPp != null && (
                    <span className="ml-1.5 text-xs font-normal text-muted-foreground">({fmtPct(share.market.m6ExcessReturnPp)})</span>
                  )}
                </div>
              </div>
              <div className="rounded border p-2">
                <div className="text-[11px] text-muted-foreground">3M / 1M / Since Q2</div>
                <div className="font-mono text-xs">
                  <span className={pctTone(share.market.m3ReturnPct)}>{fmtPct(share.market.m3ReturnPct)}</span>
                  {" · "}
                  <span className={pctTone(share.market.m1ReturnPct)}>{fmtPct(share.market.m1ReturnPct)}</span>
                  {" · "}
                  <span className={pctTone(share.market.latestReturnPct)}>{fmtPct(share.market.latestReturnPct)}</span>
                </div>
                {share.market.intradayRelease && <div className="text-[10px] text-amber-700 dark:text-amber-300">intraday release (daily bar mixes pre/post news)</div>}
              </div>
              <div className="rounded border p-2">
                <div className="text-[11px] text-muted-foreground">Valuation & ROCE</div>
                <div className="font-mono text-xs">
                  {v
                    ? [
                        v.sharePrice != null ? `₹${v.sharePrice.toLocaleString("en-IN", { maximumFractionDigits: 1 })}` : null,
                        v.peRatio != null ? `P/E ${v.peRatio.toFixed(1)}x` : null,
                        v.rocePct != null ? `ROCE ${v.rocePct.toFixed(1)}%` : null,
                        v.marketCapCr != null ? `MCap ${fmtCr(v.marketCapCr)}` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ") || "—"
                    : "—"}
                </div>
              </div>
              <div className="rounded border p-2">
                <div className="text-[11px] text-muted-foreground">Ownership flow {m.ownershipFlow?.spanLabel ? `(${m.ownershipFlow.spanLabel})` : ""}</div>
                <div className="font-mono text-xs">
                  {m.ownershipFlow
                    ? [
                        m.ownershipFlow.instSpan != null ? `Inst ${fmtPct(m.ownershipFlow.instSpan, 2).replace("%", "pp")}` : null,
                        m.ownershipFlow.fiiSpan != null ? `FII ${fmtPct(m.ownershipFlow.fiiSpan, 2).replace("%", "pp")}` : null,
                        m.ownershipFlow.diiSpan != null ? `DII ${fmtPct(m.ownershipFlow.diiSpan, 2).replace("%", "pp")}` : null,
                        m.ownershipFlow.promoter1q != null ? `Prom 1Q ${fmtPct(m.ownershipFlow.promoter1q, 2).replace("%", "pp")}` : null,
                      ]
                        .filter(Boolean)
                        .join(" · ") || "Flat / unavailable"
                    : "Unavailable"}
                </div>
              </div>
            </div>

            {m.quarterSeries.length > 0 && (
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Quarter end</TableHead>
                      <TableHead className="text-right">Rev YoY</TableHead>
                      <TableHead className="text-right">PAT YoY</TableHead>
                      <TableHead className="text-right">EBITDA margin</TableHead>
                      <TableHead>Evidence</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {m.quarterSeries.map((q) => (
                      <TableRow key={q.periodEnd}>
                        <TableCell className="font-mono text-xs">{fmtDate(q.periodEnd)}</TableCell>
                        <TableCell className={`text-right font-mono text-xs ${pctTone(q.revenueYoYPct)}`}>{fmtPct(q.revenueYoYPct)}</TableCell>
                        <TableCell className={`text-right font-mono text-xs ${pctTone(q.patYoYPct)}`}>{fmtPct(q.patYoYPct)}</TableCell>
                        <TableCell className="text-right font-mono text-xs">{q.ebitdaMarginPct != null ? `${q.ebitdaMarginPct.toFixed(1)}%` : "—"}</TableCell>
                        <TableCell className="text-xs text-muted-foreground">{humanize(q.sourceStatus)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}

              <div className="grid gap-4 md:grid-cols-2">
              <div>
                <h4 className="mb-1 text-xs font-semibold uppercase text-emerald-700 dark:text-emerald-400">Why thesis / price is working</h4>
                {m.proofPoints.length ? (
                  <ul className="list-disc space-y-1 pl-4 text-xs">
                    {m.proofPoints.map((pt, i) => <li key={i}>{pt}</li>)}
                  </ul>
                ) : (
                  <span className="text-xs text-muted-foreground">No strong positive drivers triggered yet.</span>
                )}
              </div>
              <div>
                <h4 className="mb-1 text-xs font-semibold uppercase text-amber-700 dark:text-amber-400">Friction / risks to watch</h4>
                {m.cautions.length ? (
                  <ul className="list-disc space-y-1 pl-4 text-xs">
                    {m.cautions.map((c, i) => <li key={i}>{c}</li>)}
                  </ul>
                ) : (
                  <span className="text-xs text-muted-foreground">No immediate friction flags.</span>
                )}
              </div>
            </div>
          {m.expectations && (
            <div className="mt-3 grid gap-2 rounded border bg-muted/20 p-2.5 text-xs sm:grid-cols-3">
              <div>
                <div className="text-[11px] text-muted-foreground">Delivered (latest Q YoY)</div>
                <div className="font-mono font-semibold">
                  Rev {fmtPct(m.expectations.deliveredRevYoYPct)} · PAT {fmtPct(m.expectations.deliveredPatYoYPct)}
                  {m.expectations.patBasis ? ` (${m.expectations.patBasis})` : ""}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-muted-foreground">Management guidance</div>
                <div className="font-medium">{m.expectations.guidedGrowthSummary || "No explicit full-year growth guide"}</div>
              </div>
              <div>
                <div className="text-[11px] text-muted-foreground">Market-implied growth (reverse DCF)</div>
                <div className="font-mono font-semibold">
                  {m.expectations.valuationFresh
                    ? (m.expectations.impliedGrowthPct != null
                        ? `${m.expectations.impliedGrowthPct.toFixed(1)}% CAGR (${m.expectations.peRatio?.toFixed(1)}x P/E)`
                        : `${humanize(m.expectations.impliedGrowthStatus)} (${m.expectations.peRatio?.toFixed(1)}x P/E)`)
                    : `Withheld (${m.expectations.valuationAgeDays != null ? `${m.expectations.valuationAgeDays}d old` : "stale"})`}
                </div>
              </div>
            </div>
          )}
          </div>
        </Section>
      )}
      {share.milestones && (
        <Section
          title="What changed in the business & what proves it next"
          right={share.weaknessCheck?.eligible
            ? <StatusPill status="INFLECTING_WATCH" label="Weakness watch (display-only)" />
            : undefined}
        >
          <div className="space-y-2 text-xs">
            {share.milestones.latestChanged && (
              <div className="rounded border p-2">
                <div className="flex flex-wrap items-center gap-2">
                  <StatusPill status="INFLECTING_WATCH" label={humanize(share.milestones.latestChanged.stage)} />
                  <span className="text-muted-foreground">{fmtDate(share.milestones.latestChanged.date)}</span>
                  {share.milestones.latestChanged.corroborations > 1 && (
                    <span className="font-mono text-[11px] text-muted-foreground">{share.milestones.latestChanged.corroborations} corroborating disclosures</span>
                  )}
                  <SourceLink url={share.milestones.latestChanged.sourceUrl} />
                </div>
                <p className="mt-1">{share.milestones.latestChanged.summary}</p>
              </div>
            )}
            {share.milestones.milestones.length > 1 && (
              <div>
                <div className="mb-1 text-[11px] font-semibold uppercase text-muted-foreground">Earlier milestones</div>
                <ul className="space-y-1">
                  {share.milestones.milestones.slice(1).map((ms, i) => (
                    <li key={i} className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <StatusPill status="INFLECTING_WATCH" label={humanize(ms.stage)} className="text-[10px]" />
                      <span className="text-muted-foreground">{fmtDate(ms.date)}</span>
                      <span>{ms.summary}</span>
                      {ms.corroborations > 1 && <span className="font-mono text-muted-foreground">({ms.corroborations} filings)</span>}
                      {ms.sourceUrl && <SourceLink url={ms.sourceUrl} />}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {share.milestones.multiHorizonTargets.length > 0 && (
              <div>
                <div className="mb-1 text-[11px] font-semibold uppercase text-muted-foreground">What management said happens next (by horizon &amp; unit)</div>
                <ul className="list-disc space-y-1 pl-4">
                  {share.milestones.multiHorizonTargets.map((t, i) => (
                    <li key={i}>
                      <span className="font-mono font-semibold">{t.horizon}</span>{" "}
                      <span className="text-muted-foreground">({t.measure.toLowerCase()})</span>: {t.text}{" "}
                      {t.sourceUrl && <SourceLink url={t.sourceUrl} />}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {share.milestones.provesNext && (
              <div className="text-sky-700 dark:text-sky-300">
                <span className="font-semibold">What counts as delivery next:</span> {share.milestones.provesNext}
              </div>
            )}
            {share.weaknessCheck && (
              <div className="text-[11px] text-muted-foreground">
                Watchlist check: {share.weaknessCheck.eligible ? `Eligible (${share.weaknessCheck.context})` : `Not flagged (${share.weaknessCheck.disqualifiers.map(humanize).join(", ")})`}
              </div>
            )}
          </div>
        </Section>
      )}
      {share.result && (
        <Section title={`Consolidated result · ${fmtDate(share.result.periodEnd)}`} right={<SourceLink url={share.result.url} label="filing" />}>
          <dl className="space-y-1">
            <div className="flex flex-wrap gap-x-2"><dt>Revenue from operations</dt><dd>{fmtCr(share.result.revenueCr)} ({fmtPct(share.result.revenueYoYPct)} YoY)</dd></div>
            <div className="flex flex-wrap gap-x-2">
              <dt>{share.result.patBasis === 'OWNERS' ? 'Owners’ PAT' : share.result.patBasis === 'GROUP' ? 'Group PAT' : 'Reported PAT'}</dt>
              <dd>{fmtCr(share.result.patCr)} ({fmtPct(share.result.patYoYPct)} YoY) <SourceLink url={share.result.patSourceUrl} />{' '}
                {share.result.patComparisonSourceUrl !== share.result.patSourceUrl && <SourceLink url={share.result.patComparisonSourceUrl} label="prior" />}</dd>
            </div>
            {share.result.ebitdaMarginPct != null && <div className="flex flex-wrap gap-x-2"><dt>Calculated EBITDA margin</dt>
              <dd>{share.result.ebitdaMarginPct.toFixed(1)}%{share.result.ebitdaMarginBpsDelta != null &&
                ` (${share.result.ebitdaMarginBpsDelta > 0 ? '+' : ''}${share.result.ebitdaMarginBpsDelta} bps YoY)`}</dd></div>}
          </dl>
        </Section>
      )}
      {share.commentary.commercialDevelopments.length > 0 && (
        <Section title="Commercial developments">
          <ul className="space-y-2">
            {share.commentary.commercialDevelopments.map((item, i) => <li key={i}>
              <span className="font-medium">{item.stage === 'IN_EXECUTION' ? 'In execution' : 'Pipeline disclosure'}</span>{' · '}
              <span className="text-muted-foreground">{fmtDate(item.filingDate)}</span>{' · '}{item.text} <SourceLink url={item.url} />
            </li>)}
          </ul>
        </Section>
      )}
      {share.commentary.operatingHighlights.length > 0 && (
        <Section title="Operating highlights from filings">
          <ul className="space-y-2">
            {share.commentary.operatingHighlights.map((item, i) => <li key={i}>
              {item.text} <span className="text-xs text-muted-foreground">{fmtDate(item.filingDate)}</span> <SourceLink url={item.url} />
            </li>)}
          </ul>
        </Section>
      )}
      <Section title="Recorded thesis status" right={<div className="flex items-center gap-1.5">{share.thesisProvisional && <StatusPill status="PROVISIONAL" label="Provisional baseline" />}<StatusPill status={share.thesis.status} /></div>}>
        {(share.thesisProvisional || (share.delivery?.job && share.delivery.job.status !== "COMPLETE")) && (
          <div className="mb-3 rounded border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-amber-900 dark:text-amber-200">
            <span className="font-semibold">Provisional baseline:</span>{" "}
            {share.delivery?.job ? (
              <span>
                Onboarding {share.delivery.job.status.toLowerCase()} ({share.delivery.job.documentsDone ?? 0}/{share.delivery.job.documentsTotal ?? "?"} filings
                {share.delivery.job.xbrlSyncedAt ? ` · XBRL ${share.delivery.job.xbrlQuarters ?? 0}Q` : ""}
                {share.delivery.job.priceSyncedAt ? " · Price synced" : ""}
                {share.delivery.job.ownershipSyncedAt ? ` · Reg 31 ${share.delivery.job.ownershipQuarters ?? 0}Q` : ""}
                {share.delivery.job.candidatesSyncedAt ? ` · ${share.delivery.job.candidatesCount ?? 0} /review candidates` : ""}).{" "}
              </span>
            ) : null}
            Save a reviewed investment thesis below or review imported candidates in <Link to="/review" className="underline">Review Queue</Link>.
          </div>
        )}
        {share.thesis.drivers.length ? (
          <ul className="space-y-2">
            {share.thesis.drivers.map((d: { driver?: string; status?: string; evidence?: string; sourceUrl?: string; filingDate?: string }, i: number) => (
              <li key={i} className="rounded border p-2">
                <div className="flex flex-wrap items-center gap-2"><span className="font-medium">{d.driver}</span><StatusPill status={d.status} /></div>
                {d.evidence && <p className="mt-1 text-muted-foreground">{d.evidence}</p>}
                <div className="mt-1 text-xs text-muted-foreground">{fmtDate(d.filingDate)} <SourceLink url={d.sourceUrl} /></div>
              </li>
            ))}
          </ul>
        ) : <Empty>No thesis drivers recorded.</Empty>}
        {share.thesis.reviewReasons.length > 0 && <p className="mt-2 text-xs text-muted-foreground">Needs review: {share.thesis.reviewReasons.map((r: string) => humanize(r)).join(", ")}</p>}
      </Section>
      <Section title="Your investment thesis"><ThesisEditor share={share} /></Section>
      <Section title="Risks and initiatives from recent filings">
        <div className="grid gap-4 md:grid-cols-2">
          {[["Risks management raised", share.commentary.challenges], ["New initiatives", share.commentary.initiatives]].map(([title, items]) => (
            <div key={title as string}>
              <h4 className="mb-1 text-xs font-semibold uppercase text-muted-foreground">{title as string}</h4>
              {(items as ShareDetail["commentary"]["challenges"]).length ? (
                <ul className="space-y-1">{(items as ShareDetail["commentary"]["challenges"]).slice(0, 8).map((x, i) => <li key={i}>{x.text} <SourceLink url={x.url} /></li>)}</ul>
              ) : <span className="text-xs text-muted-foreground">none recorded</span>}
            </div>
          ))}
        </div>
      </Section>
    </>
  );
}

const outcomeText = (t: Track) => {
  if (t.outcomeOnOriginal && t.originalTiming === "FIRST_SEEN_MID_YEAR") return <StatusPill status="STRETCH" label={`Mid-year guide ${t.outcomeOnOriginal.status.toLowerCase()}: not counted`} />;
  if (t.outcomeOnOriginal) return <StatusPill status={t.outcomeOnOriginal.status} label={`Original guide ${t.outcomeOnOriginal.status.toLowerCase()}`} />;
  if (t.state === "STATEMENT_CONFLICT") return <StatusPill status="CONFLICT" label="Statement conflict: not judged" />;
  return <StatusPill status={t.state} />;
};

function TrackCard({ t }: { t: Track }) {
  return (
    <div className="rounded border p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold">{t.fy} {t.label}</span>
        {outcomeText(t)}
        {t.evidence && <StatusPill status={t.evidence.status} label={t.evidence.status === "CORROBORATED" ? "confirmed by next filing" : t.evidence.status === "SINGLE_STATEMENT" ? "single statement" : "figures disagree"} />}
        {t.evidence?.figuresFromOcr && <StatusPill status="info" label="read by OCR" />}
      </div>
      <ol className="mt-2 flex flex-wrap items-center gap-1 text-xs">
        {t.versions.map((v, i) => (
          <li key={i} className="flex items-center gap-1">
            {i > 0 && <span className="text-muted-foreground">→</span>}
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono">{fmtDate(v.date)}: {t.kind === "REVENUE_ABS" ? `₹${v.lo}${v.hi > v.lo ? `–${v.hi}` : ""} Cr` : `${v.lo}${v.hi > v.lo ? `–${v.hi}` : ""}%`}</span>
            {v.change !== "INITIAL" && <StatusPill status={v.change === "MAINTAINED" ? undefined : v.change} label={v.change.toLowerCase()} className="text-[10px]" />}
          </li>
        ))}
      </ol>
      {t.outcomeOnOriginal?.line && <p className="mt-2 text-xs">{t.outcomeOnOriginal.line}</p>}
      {t.fullYearStatementUrl && <p className="mt-1 flex gap-3 text-xs">
        <SourceLink url={t.fullYearStatementUrl} label={t.evidence?.sourceKind === "EXCHANGE_XBRL" ? "NSE annual result" : "Annual result"} />
        <SourceLink url={t.evidence?.comparisonUrl} label="Prior-year result" />
      </p>}
      {t.originalTiming === "FIRST_SEEN_MID_YEAR" && (
        <p className="mt-1 text-[11px] text-muted-foreground">The year's original guide was not found (first version seen after July). A later, better-informed guide is not a fair test of credibility, so this year is left out of the delivery record.</p>
      )}
      {t.evidence?.status === "CONFLICT" && (
        <p className="mt-2 text-xs text-red-700 dark:text-red-400">
          {t.evidence.checks.filter((c) => c.diffPct > 2).map((c) => `${c.field} ${c.value} vs ${c.other} in the ${fmtDate(c.from)} filing (${c.diffPct}% apart)`).join("; ")}
        </p>
      )}
      {!t.outcomeOnOriginal && t.pacing.slice(-1).map(pacing => <p key={pacing.asOf} className="mt-2 text-xs">
        {pacing.line} <SourceLink url={pacing.url} label="result" />{" "}
        {pacing.guideDate && <>Guide in effect at filing: {pacing.guideText} from {fmtDate(pacing.guideDate)} <SourceLink url={pacing.guideUrl} label="guidance" /></>}
      </p>)}
      {t.original.quote && <blockquote className="mt-2 border-l-2 pl-2 text-xs italic text-muted-foreground">“{t.original.quote}” <SourceLink url={t.original.url} /></blockquote>}
    </div>
  );
}

function GuidanceTab({ share }: { share: ShareDetail }) {
  const f = share.fulfilment;
  const issuer = useIssuerTranscripts(share.ticker);
  const traj = [...share.guidance.trajectory].sort((a, b) => b.fy.localeCompare(a.fy) || a.label.localeCompare(b.label));
  return (
    <>
      <Section title={`This year${f?.fiscalYear ? ` (${f.fiscalYear})` : ""}`} right={f && <StatusPill status={f.verdict} label={f.verdictText ?? humanize(f.verdict)} />}>
        {!f || !f.items.length ? <Empty>No source-linked full-year guide to pace yet.</Empty> : (
          <ul className="space-y-2">
            {f.items.map((i) => (
              <li key={`${i.kind}-${i.fy}`} className="rounded border p-2">
                <div className="flex flex-wrap items-center gap-2"><StatusPill status={i.status} /><span className="text-xs">{i.line}</span></div>
                {i.quote && <blockquote className="mt-1 border-l-2 pl-2 text-xs italic text-muted-foreground">“{i.quote}” <SourceLink url={i.source.url} /></blockquote>}
                {i.flags.length > 0 && <div className="mt-1 text-[11px] text-muted-foreground">{i.flags.map(humanize).join(" · ")}</div>}
              </li>
            ))}
          </ul>
        )}
        {f && f.revisions.length > 0 && (
          <div className="mt-3"><h4 className="mb-1 text-xs font-semibold uppercase text-muted-foreground">Revisions</h4>
            <ul className="space-y-1 text-xs">{f.revisions.map((r, i) => <li key={i}><StatusPill status={r.direction} /> {r.text} <SourceLink url={r.url} /></li>)}</ul></div>
        )}
        {f?.statement && <p className="mt-2 text-[11px] text-muted-foreground">Paced on the {fmtDate(f.statement.quarterEnded)} {f.statement.ytdMonths}-month {f.statement.scope?.toLowerCase()} statement. {f.caveat}</p>}
      </Section>
      {share.guidance.operatingOutlook.length > 0 && <Section title="Operating growth outlook">
        <p className="mb-2 text-xs text-muted-foreground">Extracted targets from recent calls and presentations. Review the scope and timing in the filing.</p>
        <ul className="space-y-2 text-xs">
          {share.guidance.operatingOutlook.map((item, i) => <li key={i} className="rounded border p-2">
            <div className="font-medium">{[humanize(item.businessScope), humanize(item.metric), /UNRESOLVED|UNKNOWN/i.test(item.targetPeriod || '') ? 'Horizon unclear' : item.targetPeriod?.replace(/_/g, ' '), humanize(item.modality)].filter(Boolean).join(' · ')}</div>
            <p className="mt-1">{item.quote} <SourceLink url={item.url} /></p>
            {item.reviewStatus === 'REVIEWED' && <p className="text-muted-foreground">Source reviewed</p>}
          </li>)}
        </ul>
      </Section>}
      {(share.reviewedDeliverySummary?.ledgerStatus === "AVAILABLE" || share.guidance.reviewedDelivery.length > 0) && (
        <Section title="Reviewed management delivery">
          {share.reviewedDeliverySummary && <p className="mb-2 text-xs text-muted-foreground">
            {share.reviewedDeliverySummary.due ? `${share.reviewedDeliverySummary.due} reviewed original promises due · ${share.reviewedDeliverySummary.met} met · ${share.reviewedDeliverySummary.missed} missed · ${share.reviewedDeliverySummary.unresolved} unresolved` : "No reviewed original promises due."}
            {share.reviewedDeliverySummary.candidates > 0 && ` ${share.reviewedDeliverySummary.candidates} extracted claims await review.`}
          </p>}
          <ul className="space-y-2 text-xs">
            {share.guidance.reviewedDelivery.map(item => (
              <li key={item.claimId} className="rounded border p-2">
                <div className="flex items-center gap-2"><strong>{item.fiscalYear} · {item.kind === "ROCE" ? "ROCE" : humanize(item.kind)}</strong><StatusPill status={item.status} /></div>
                <p className="mt-1">Original target: {item.originalGuide} <SourceLink url={item.sourceUrl} /></p>
                <p className="mt-1">Reported outcome: {item.statement} <SourceLink url={item.resultSource} /></p>
              </li>
            ))}
          </ul>
          {share.guidance.openPromises.length > 0 && <ul className="mt-2 space-y-2 text-xs">
            {share.guidance.openPromises.map(item => <li key={item.id} className="rounded border p-2">
              <div className="font-medium">{humanize(item.metric)} · {item.businessScope} · {fmtDate(item.targetPeriodEnd)}</div>
              <p className="mt-1">{item.quote} <SourceLink url={item.url} /></p>
              <p className="mt-1 text-muted-foreground">{humanize(item.status)}</p>
            </li>)}
          </ul>}
        </Section>
      )}
      {share.guidance.reviewedContext.length > 0 && (
        <Section title="Guidance context · Outside the delivery score">
          <ul className="space-y-2 text-xs">
            {share.guidance.reviewedContext.map(item => (
              <li key={item.claimId} className="rounded border p-2">
                <div className="font-medium">{item.fiscalYear} · {humanize(item.kind)} · {humanize(item.modality)}</div>
                <p className="mt-1">Management outlook: {item.originalGuide} <SourceLink url={item.sourceUrl} /></p>
                <p className="mt-1">Reported outcome: {item.statement} <SourceLink url={item.resultSource} /></p>
              </li>
            ))}
          </ul>
        </Section>
      )}
      <Section title="Automated guidance history (2 years)" right={share.delivery && <StatusPill status={share.delivery.label} />}>
        {!traj.length ? <Empty>{share.delivery?.job && share.delivery.job.status !== "COMPLETE" ? `History is still being read (${share.delivery.job.documentsDone ?? 0}/${share.delivery.job.documentsTotal ?? "?"} filings).` : "No company-wide financial target passed the checks for grading."}</Empty>
          : <div className="space-y-3">{traj.map((t) => <TrackCard key={`${t.fy}-${t.kind}`} t={t} />)}</div>}
      </Section>
      {(issuer.isLoading || issuer.error || Boolean(issuer.data?.transcripts.length)) && (
        <Section title="Verified issuer transcripts">
          {issuer.isLoading ? <Loading /> : issuer.error ? <ErrorState error={issuer.error} /> : (
            <ul className="space-y-2 text-xs">
              {issuer.data?.transcripts.map(t => (
                <li key={`${t.fiscalYear}-${t.quarter}-${t.pdfSha256}`} className="rounded border p-2">
                  <div className="font-medium">Q{t.quarter} FY{String(t.fiscalYear).slice(-2)} earnings call · {fmtDate(t.callDate)} <SourceLink url={t.sourceUrl} /></div>
                  <div className="text-muted-foreground">{t.pages} pages · Verification recorded {fmtDate(t.firstVerifiedAt)} · {t.firstPublishedAt ? `Published ${fmtDate(t.firstPublishedAt)}` : "Original publication date unknown"}</div>
                  <details className="mt-1 text-muted-foreground"><summary>Source details</summary>
                    <div>Issuer archive <SourceLink url={t.archiveUrl} /></div>
                    <div className="break-all">PDF SHA-256 {t.pdfSha256}</div>
                  </details>
                </li>
              ))}
            </ul>
          )}
        </Section>
      )}
    </>
  );
}

function ResultsTab({ share }: { share: ShareDetail }) {
  const { data, isLoading, error } = useStatements(share.ticker);
  return (
    <Section title="Results statements (parsed from filings)">
      {isLoading ? <Loading /> : error ? <ErrorState error={error} /> : !data?.statements.length ? <Empty>No statements read yet.</Empty> : (
        <div className="overflow-x-auto">
          <Table>
            <TableHeader><TableRow><TableHead>Period</TableHead><TableHead>Scope</TableHead><TableHead className="text-right">Revenue</TableHead><TableHead className="text-right">YoY</TableHead>
              <TableHead className="text-right">EBITDA margin</TableHead><TableHead className="text-right">PAT YoY</TableHead><TableHead>Year to date / full year</TableHead><TableHead>Source</TableHead></TableRow></TableHeader>
            <TableBody>
              {data.statements.map((s, i) => (
                <TableRow key={i}>
                  <TableCell className="font-mono text-xs">{fmtDate(s.periodEnd)}</TableCell>
                  <TableCell className="text-xs">{s.scope?.toLowerCase() ?? "—"}{s.figuresFromOcr ? " · OCR" : ""}</TableCell>
                  <TableCell className="text-right font-mono text-xs">{fmtCr(s.revenueCr)}</TableCell>
                  <TableCell className={`text-right font-mono text-xs ${pctTone(s.revenueYoYPct)}`}>{fmtPct(s.revenueYoYPct)}</TableCell>
                  <TableCell className="text-right font-mono text-xs">{s.ebitdaMarginPct === null || s.ebitdaMarginPct === undefined ? "—" : `${s.ebitdaMarginPct.toFixed(1)}%`}</TableCell>
                  <TableCell className={`text-right font-mono text-xs ${pctTone(s.patYoYPct)}`}>
                    {fmtPct(s.patYoYPct)}{s.patBasis && <span className="block text-muted-foreground">{s.patBasis.toLowerCase()}</span>}
                  </TableCell>
                  <TableCell className="text-xs">{s.fyRevenueCr ? `FY ${fmtCr(s.fyRevenueCr)} (${fmtPct(s.fyRevenueYoYPct)})` : s.ytdRevenueCr ? `${s.ytdMonths}M ${fmtCr(s.ytdRevenueCr)} (${fmtPct(s.ytdRevenueYoYPct)})` : "—"}</TableCell>
                  <TableCell><SourceLink url={s.url} /></TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <p className="mt-2 text-[11px] text-muted-foreground">EBITDA excludes other income. Statements whose layout the parser could not read are not listed.</p>
        </div>
      )}
    </Section>
  );
}

function FilingsTab({ share }: { share: ShareDetail }) {
  const { data, isLoading, error, fetchNextPage, hasNextPage, isFetchingNextPage } = useFilings(share.ticker);
  const filings = data?.pages.flatMap((p) => p.filings) ?? [];
  return (
    <Section title="Filings and alerts">
      {isLoading ? <Loading /> : error ? <ErrorState error={error} /> : !filings.length ? <Empty>No filings stored.</Empty> : (
        <>
          <ul className="divide-y">
            {filings.map((f) => (
              <li key={f.id} className="py-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-xs text-muted-foreground">{fmtDate(f.filedAt)}</span>
                  <StatusPill status={f.alertState} />
                  {f.stance && <StatusPill status={undefined} label={`${f.stance}${f.conviction ? ` ${f.conviction}/10` : ""}`} />}
                  <span className="font-medium">{f.title}</span>
                  <SourceLink url={f.url} label="pdf" />
                </div>
                {f.verdictSummary && <p className="mt-1 text-xs text-muted-foreground">{f.verdictSummary}</p>}
                {f.error && f.alertState !== "SENT" && <p className="mt-1 text-xs text-red-700 dark:text-red-400">{f.error}</p>}
              </li>
            ))}
          </ul>
          {hasNextPage && <Button variant="outline" size="sm" className="mt-2" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>{isFetchingNextPage ? "Loading…" : "Older filings"}</Button>}
        </>
      )}
    </Section>
  );
}

function OwnershipTab({ share }: { share: ShareDetail }) {
  const o = share.ownership as { history?: Array<{ quarter: string; promoters: number; fiis: number; diis: number; public_holding: number; sourceUrl?: string }>; sourceStatus?: string; changesPp?: Record<string, number> } | null;
  return (
    <Section title="Shareholding">
      {!o?.history?.length ? <Empty>No shareholding history.</Empty> : (
        <>
          <Table>
            <TableHeader><TableRow><TableHead>Quarter</TableHead><TableHead className="text-right">Promoters</TableHead><TableHead className="text-right">FII</TableHead><TableHead className="text-right">DII</TableHead><TableHead className="text-right">Public</TableHead></TableRow></TableHeader>
            <TableBody>{o.history.map((h) => (
              <TableRow key={h.quarter}><TableCell className="font-mono text-xs">{h.quarter}</TableCell>
                {[h.promoters, h.fiis, h.diis, h.public_holding].map((v, i) => <TableCell key={i} className="text-right font-mono text-xs">{v?.toFixed(2)}%</TableCell>)}</TableRow>
            ))}</TableBody>
          </Table>
          <p className="mt-2 text-[11px] text-muted-foreground">
            Source: {humanize(o.sourceStatus)} ({o.sourceStatus === "OFFICIAL_EXCHANGE_REG31" ? "NSE/BSE Reg 31 XBRL, hashed" : "secondary import, hashed"}). <SourceLink url={o.history[0]?.sourceUrl} />
          </p>
        </>
      )}
    </Section>
  );
}

export default function SharePage() {
  const { ticker = "" } = useParams();
  const { data, isLoading, error, refetch } = useShare(ticker.toUpperCase());
  if (isLoading) return <Loading label={`Loading ${ticker}`} />;
  if (error) return <ErrorState error={error} onRetry={() => void refetch()} />;
  const share = data!.share;
  return (
    <div>
      <Link to="/" className="mb-3 inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"><ArrowLeft className="h-3 w-3" />Portfolio</Link>
      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-mono text-xl font-semibold">{share.ticker}</h1>
          <p className="text-sm text-muted-foreground">{share.companyName} · {share.category}{share.codes.nse ? ` · NSE ${share.codes.nse}` : ""}{share.codes.bse ? ` · BSE ${share.codes.bse}` : ""}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill status={share.thesisStatus} />
          {share.momentum && <StatusPill status={share.momentum.regime} />}
          {share.fulfilment && <StatusPill status={share.fulfilment.verdict} />}
          {share.delivery && <StatusPill status={share.delivery.label} />}
          {share.market.m6ReturnPct != null && (
            <span className={`font-mono text-sm font-semibold ${pctTone(share.market.m6ReturnPct)}`}>{fmtPct(share.market.m6ReturnPct)} 6M</span>
          )}
          <span className={`font-mono text-sm ${pctTone(share.market.latestReturnPct)}`}>{fmtPct(share.market.latestReturnPct)} since result</span>
          {share.market.intradayRelease && <StatusPill status="STRETCH" label="Intraday bar" className="text-[10px]" />}
          {share.market.baselineDate && share.market.latestObservationDate && <span className="text-xs text-muted-foreground">{fmtDate(share.market.baselineDate)} close → {fmtDate(share.market.latestObservationDate)} close</span>}
          {share.market.historyGapDate && <span className="text-xs text-muted-foreground">Price history missing for {fmtDate(share.market.historyGapDate)}</span>}
        </div>
      </div>
      <Tabs defaultValue="guidance">
        <TabsList className="mb-3 flex-wrap h-auto">
          <TabsTrigger value="guidance">Guidance</TabsTrigger>
          <TabsTrigger value="summary">Summary</TabsTrigger>
          <TabsTrigger value="results">Results</TabsTrigger>
          <TabsTrigger value="filings">Filings & alerts</TabsTrigger>
          <TabsTrigger value="ownership">Ownership</TabsTrigger>
        </TabsList>
        <TabsContent value="guidance"><GuidanceTab share={share} /></TabsContent>
        <TabsContent value="summary"><SummaryTab share={share} /></TabsContent>
        <TabsContent value="results"><ResultsTab share={share} /></TabsContent>
        <TabsContent value="filings"><FilingsTab share={share} /></TabsContent>
        <TabsContent value="ownership"><OwnershipTab share={share} /></TabsContent>
      </Tabs>
    </div>
  );
}
