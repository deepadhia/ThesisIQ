/** Small shared pieces: status pills, evidence tiers, source links, numbers, and loading / error / empty states. */
import { ExternalLink, AlertTriangle, Loader2, Inbox } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

type Tone = "good" | "ok" | "warn" | "bad" | "neutral" | "info";
const TONE: Record<Tone, string> = {
  good: "bg-emerald-500/15 text-emerald-600 border-emerald-500/30 dark:text-emerald-400",
  ok: "bg-sky-500/15 text-sky-700 border-sky-500/30 dark:text-sky-300",
  warn: "bg-amber-500/15 text-amber-700 border-amber-500/30 dark:text-amber-300",
  bad: "bg-red-500/15 text-red-700 border-red-500/30 dark:text-red-400",
  info: "bg-violet-500/15 text-violet-700 border-violet-500/30 dark:text-violet-300",
  neutral: "bg-muted text-muted-foreground border-border",
};

/** One place that decides how every status word looks. Unknown words are neutral, never green. */
const STATUS_TONE: Record<string, Tone> = {
  AHEAD: "good", ON_TRACK: "good", MET: "good", FULFILLING_AND_PROMISING: "good", FULFILLING: "good", DELIVERS_ON_GUIDANCE: "good",
  ONE_GUIDE_JUDGED_MET: "good", THESIS_CONFIRMED_BEAT: "good", RAISED: "good", STRONG_GROWTH_GUIDE: "good", SENT: "good", COMPLETE: "good",
  CORROBORATED: "good", COMPOUNDING_STRONG: "good", ACCELERATING: "good", COMPOUNDING: "good", REVIEWED: "good",
  STRETCH: "warn", PARTIAL: "warn", PARTLY_FULFILLING: "warn", MIXED: "warn", MIXED_DELIVERY: "warn", MIXED_REVISION: "warn",
  ONE_GUIDE_JUDGED_PARTIAL: "warn", TEMPORARY_FRICTION: "warn", GROWING_BUT_THESIS_UNCONFIRMED: "warn", PARKED_RETRYING: "warn",
  MIXED_OR_DIGESTING: "warn", DECELERATING: "warn", PROVISIONAL: "warn",
  ON_EVENING_BOARD: "info", WAITING_FOR_DIGEST: "info", PROCESSING: "info", READING: "info", PROMISING_NOT_YET_PROVEN: "info", CANDIDATE: "info",
  GROWTH_GUIDE: "ok", SINGLE_STATEMENT: "ok", IN_PROGRESS: "ok", ONLY_MID_YEAR_GUIDES_JUDGED: "neutral",
  INFLECTING_WATCH: "ok", INFLECTING_UP: "ok",
  BEHIND: "bad", MISSED: "bad", AT_RISK: "bad", CUT: "bad", PROMISES_MORE_THAN_DELIVERS: "bad", ONE_GUIDE_JUDGED_MISSED: "bad",
  THESIS_DEVIATION: "bad", NEEDS_REVIEW: "bad", FAILED_RETRYING: "bad", CONFLICT: "bad", STATEMENT_CONFLICT: "bad",
  LAGGING_OR_DEVIATING: "bad", PROFIT_LAGGING: "bad", REJECTED: "bad",
};
export const humanize = (s?: string | null) => (s ? s.replace(/_/g, " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase()) : "—");

export function StatusPill({ status, label, className }: { status?: string | null; label?: string; className?: string }) {
  const tone = (status && STATUS_TONE[status]) || "neutral";
  return <Badge variant="outline" className={cn("font-mono text-[11px] font-medium whitespace-nowrap", TONE[tone], className)}>{label ?? humanize(status)}</Badge>;
}

export function SourceLink({ url, label = "source", className }: { url?: string | null; label?: string; className?: string }) {
  if (!url) return <span className={cn("text-xs text-muted-foreground", className)}>no source</span>;
  return (
    <a href={url} target="_blank" rel="noreferrer noopener" className={cn("inline-flex items-center gap-0.5 text-xs text-primary hover:underline", className)}>
      {label}<ExternalLink className="h-3 w-3" />
    </a>
  );
}

export const fmtCr = (v?: number | null) => (v === null || v === undefined ? "—" : `₹${v.toLocaleString("en-IN", { maximumFractionDigits: 0 })} Cr`);
export const fmtPct = (v?: number | null, digits = 1) => (v === null || v === undefined ? "—" : `${v > 0 ? "+" : ""}${v.toFixed(digits)}%`);
export const fmtDate = (v?: string | null) => {
  if (!v) return "—";
  const d = new Date(v.length === 10 ? `${v}T00:00:00` : v);
  return Number.isNaN(d.getTime()) ? v : d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
};
export const pctTone = (v?: number | null) => (v === null || v === undefined ? "text-muted-foreground" : v >= 0 ? "text-emerald-600 dark:text-emerald-400" : "text-red-600 dark:text-red-400");

export function Loading({ label = "Loading" }: { label?: string }) {
  return <div className="flex items-center gap-2 p-8 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />{label}…</div>;
}
export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const message = error instanceof Error ? error.message : "Something went wrong";
  return (
    <div role="alert" className="flex flex-col items-start gap-2 rounded-md border border-red-500/30 bg-red-500/5 p-4 text-sm">
      <span className="flex items-center gap-2 font-medium text-red-700 dark:text-red-400"><AlertTriangle className="h-4 w-4" />Could not load this view</span>
      <span className="text-muted-foreground">{message}</span>
      {onRetry && <button type="button" className="text-primary underline" onClick={onRetry}>Try again</button>}
    </div>
  );
}
export function Empty({ children }: { children: React.ReactNode }) {
  return <div className="flex items-center gap-2 rounded-md border border-dashed p-6 text-sm text-muted-foreground"><Inbox className="h-4 w-4" />{children}</div>;
}
export function PageHeader({ title, subtitle, right }: { title: string; subtitle?: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-muted-foreground">{subtitle}</p>}
      </div>
      {right}
    </div>
  );
}
