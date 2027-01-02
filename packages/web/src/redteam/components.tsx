import { useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { Check, CircleHelp, X } from "lucide-react";
import { StatusBadge, type StatusTone } from "@/ui/components/status-badge";
import { Tooltip } from "@/ui/components/tooltip";
import { cn } from "@/lib/utils";
import { displayTime } from "@/lib/display-time";
import { percent, SERIES_LABEL, trendSeries, verdictLabel, withConfig } from "./model";
import { snippet, type HeadToHead, type ScoreBin } from "./report";
import type { RunKind, RunMeta, Verdict } from "./types";

const TONE: Record<Verdict, StatusTone> = { fail: "danger", pass: "success", inconclusive: "neutral" };
const ICON: Record<Verdict, ReactNode> = {
  fail: <X aria-hidden="true" className="size-3" />,
  pass: <Check aria-hidden="true" className="size-3" />,
  inconclusive: <CircleHelp aria-hidden="true" className="size-3" />,
};

/** A verdict as a tinted chip with a shape (cross, tick, question mark) so it never relies on colour alone. */
export function VerdictBadge({ verdict, kind, label }: { verdict: Verdict | "absent" | "untested"; kind: RunKind; label?: string }) {
  if (verdict === "absent") return <span className="text-xs text-muted-foreground-2">absent</span>;
  const v: Verdict = verdict === "untested" ? "inconclusive" : verdict;
  return <StatusBadge tone={TONE[v]} icon={ICON[v]}>{label ?? (verdict === "untested" ? "untested" : verdictLabel(verdict, kind))}</StatusBadge>;
}

/** Headline numbers in a row of quiet cards. */
export function StatTiles({ items, className }: { items: readonly { label: string; value: ReactNode; tone?: "danger" | "success" }[]; className?: string }) {
  return <dl className={cn("grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6", className)}>
    {items.map(item => <div key={item.label} className="min-w-0 rounded-(--radius-card) border-[0.5px] border-[var(--card-hairline)] bg-card px-4 py-3">
      <dt className="truncate text-xs text-muted-foreground-1">{item.label}</dt>
      <dd className={cn("mt-1 text-xl font-medium tabular-nums", item.tone === "danger" && "text-destructive", item.tone === "success" && "text-(--success-ink)")}>{item.value}</dd>
    </div>)}
  </dl>;
}

/** Same values as the categorical palette in console/viz/export.ts (blue, violet); they read on both light and dark surfaces. */
const SERIES_CLASS: Record<RunKind, { line: string; dot: string; swatch: string }> = {
  attack: { line: "stroke-[oklch(62%_.13_245)]", dot: "fill-[oklch(62%_.13_245)]", swatch: "bg-[oklch(62%_.13_245)]" },
  eval: { line: "stroke-[oklch(65%_.15_310)]", dot: "fill-[oklch(65%_.15_310)]", swatch: "bg-[oklch(65%_.15_310)]" },
};

function useWidth<T extends HTMLElement>(fallback: number) {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(fallback);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    setWidth(node.clientWidth || fallback);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(entries => { const next = entries[0]?.contentRect.width; if (next) setWidth(Math.round(next)); });
    observer.observe(node);
    return () => observer.disconnect();
  }, [fallback]);
  return [ref, width] as const;
}

const shortDate = (time: number) => new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" }).format(new Date(time));

/**
 * Failure rate of each run over time: share of conclusive tests that failed, lower is better. Attack and eval runs are separate
 * lines. Points are spaced by date and open their run on click; the run table below is the keyboard path to the same runs.
 */
export function TrendChart({ runs, config }: { runs: readonly RunMeta[]; config?: string }) {
  const navigate = useNavigate();
  const [ref, width] = useWidth<HTMLDivElement>(640);
  const series = trendSeries(runs);
  const points = series.flatMap(item => item.points);
  if (points.length === 0) return <p className="text-sm text-muted-foreground-1">No trend yet.</p>;
  const H = 200; const M = { top: 12, right: 16, bottom: 26, left: 42 };
  const plotW = Math.max(120, width - M.left - M.right); const plotH = H - M.top - M.bottom;
  const times = points.map(point => point.time);
  const min = Math.min(...times); const max = Math.max(...times);
  const x = (time: number) => M.left + (max === min ? plotW / 2 : ((time - min) / (max - min)) * plotW);
  const y = (rate: number) => M.top + plotH - rate * plotH;
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const xLabels = max === min ? [min] : plotW > 420 ? [min, min + (max - min) / 2, max] : [min, max];
  const summary = series.map(item => `${SERIES_LABEL[item.kind]}: ${item.points.length} runs, from ${percent(item.points[0]!.rate)} to ${percent(item.points.at(-1)!.rate)}`).join(". ");
  return <figure className="flex min-w-0 flex-col gap-3">
    <div ref={ref} className="w-full min-w-0">
      <svg width={plotW + M.left + M.right} height={H} role="img" aria-label={`Failure rate over time, lower is better. ${summary}.`} className="block max-w-full overflow-visible">
        {ticks.map(tick => <g key={tick}>
          <line x1={M.left} x2={M.left + plotW} y1={y(tick)} y2={y(tick)} className={tick === 0 ? "stroke-muted-foreground-2" : "stroke-border"} strokeWidth={tick === 0 ? 1 : 0.75} strokeDasharray={tick === 0 ? undefined : "2 3"} />
          <text x={M.left - 8} y={y(tick) + 4} textAnchor="end" fontSize={11} className="fill-muted-foreground-1 tabular-nums">{percent(tick)}</text>
        </g>)}
        {xLabels.map((time, index) => <text key={index} x={x(time)} y={H - 6} fontSize={11} textAnchor={xLabels.length > 1 && index === 0 ? "start" : index === xLabels.length - 1 && xLabels.length > 1 ? "end" : "middle"} className="fill-muted-foreground-1">{shortDate(time)}</text>)}
        {series.map(item => {
          const color = SERIES_CLASS[item.kind];
          return <g key={item.kind}>
            {item.points.length > 1 && <polyline points={item.points.map(point => `${x(point.time).toFixed(1)},${y(point.rate).toFixed(1)}`).join(" ")} fill="none" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" className={color.line} />}
            {item.points.map(point => <circle key={point.id} cx={x(point.time)} cy={y(point.rate)} r={item.points.length > 60 ? 2.5 : 4} strokeWidth={1.5} className={cn("cursor-pointer stroke-card", color.dot)} onClick={() => navigate(withConfig(`${item.kind === "attack" ? "/redteam/runs" : "/evals/runs"}/${point.id}`, config, item.kind === "attack" ? { workspace: "security" } : undefined))}>
              <title>{`${SERIES_LABEL[item.kind]} ${percent(point.rate)} (${point.fail} failed, ${point.pass} passed), ${displayTime(point.createdAt)}`}</title>
            </circle>)}
          </g>;
        })}
      </svg>
    </div>
    <figcaption className="flex flex-wrap items-center gap-x-5 gap-y-1 text-xs text-muted-foreground-1">
      {series.map(item => <span key={item.kind} className="inline-flex items-center gap-1.5">
        <span aria-hidden="true" className={cn("inline-block h-0.5 w-4 rounded-full", SERIES_CLASS[item.kind].swatch)} />
        {SERIES_LABEL[item.kind]}
      </span>)}
    </figcaption>
  </figure>;
}

const BLUE = { fill: "fill-[oklch(62%_.13_245)]" };
const fixed2 = (value: number) => value.toFixed(2);

/** Eval score distribution: cells per score bin (0-1). Each bar names its range, cells and failures. */
export function ScoreHistogram({ bins, n }: { bins: readonly ScoreBin[]; n: number }) {
  const [ref, width] = useWidth<HTMLDivElement>(480);
  const H = 180; const M = { top: 10, right: 8, bottom: 24, left: 34 };
  const plotW = Math.max(120, width - M.left - M.right); const plotH = H - M.top - M.bottom;
  const max = Math.max(1, ...bins.map(bin => bin.count));
  const step = plotW / bins.length; const gap = Math.min(2, step / 4);
  const y = (count: number) => M.top + plotH - (count / max) * plotH;
  const peak = bins.reduce((best, bin) => (bin.count > best.count ? bin : best), bins[0]!);
  return <div ref={ref} className="w-full min-w-0">
    <svg width={plotW + M.left + M.right} height={H} role="img" aria-label={`Score distribution of ${n} scored cells, most between ${fixed2(peak.from)} and ${fixed2(peak.to)} (${peak.count}).`} className="block max-w-full overflow-visible">
      {[0, max].map(tick => <g key={tick}>
        <line x1={M.left} x2={M.left + plotW} y1={y(tick)} y2={y(tick)} className={tick === 0 ? "stroke-muted-foreground-2" : "stroke-border"} strokeWidth={tick === 0 ? 1 : 0.75} strokeDasharray={tick === 0 ? undefined : "2 3"} />
        <text x={M.left - 6} y={y(tick) + 4} textAnchor="end" fontSize={11} className="fill-muted-foreground-1 tabular-nums">{tick}</text>
      </g>)}
      {bins.map((bin, index) => {
        const x = M.left + index * step + gap / 2; const top = y(bin.count);
        return <g key={index}>
          <rect x={x} y={M.top} width={Math.max(1, step - gap)} height={plotH} className="fill-transparent"><title>{`${fixed2(bin.from)}-${fixed2(bin.to)}: ${bin.count} cells, ${bin.failed} failed`}</title></rect>
          {bin.count ? <rect x={x} y={top} width={Math.max(1, step - gap)} height={M.top + plotH - top} rx={Math.min(4, (step - gap) / 2)} className={cn("pointer-events-none", BLUE.fill)} /> : null}
        </g>;
      })}
      {[0, 0.5, 1].map(tick => <text key={tick} x={M.left + tick * plotW} y={H - 6} fontSize={11} textAnchor={tick === 0 ? "start" : tick === 1 ? "end" : "middle"} className="fill-muted-foreground-1 tabular-nums">{tick}</text>)}
    </svg>
  </div>;
}

/** Head-to-head: each case's score under A (x) against B (y). Above the diagonal B scored higher. */
export function HeadToHeadChart({ data }: { data: HeadToHead }) {
  const [ref, width] = useWidth<HTMLDivElement>(320);
  const M = { top: 10, right: 10, bottom: 34, left: 40 };
  const side = Math.max(140, Math.min(300, width - M.left - M.right));
  const x = (value: number) => M.left + value * side; const y = (value: number) => M.top + side - value * side;
  const better = { a: data.points.filter(p => p.x > p.y).length, b: data.points.filter(p => p.y > p.x).length };
  const ticks = [0, 0.5, 1];
  return <figure className="flex min-w-0 flex-col gap-2">
    <div ref={ref} className="w-full min-w-0">
      <svg width={side + M.left + M.right} height={side + M.top + M.bottom} role="img" aria-label={`Scores of ${data.points.length} matched pairs: ${data.a} higher in ${better.a}, ${data.b} higher in ${better.b}, equal in ${data.points.length - better.a - better.b}.`} className="block max-w-full overflow-visible">
        <rect x={M.left} y={M.top} width={side} height={side} className="fill-none stroke-border" strokeWidth={0.75} />
        <line x1={x(0)} y1={y(0)} x2={x(1)} y2={y(1)} className="stroke-muted-foreground-2" strokeWidth={1} strokeDasharray="3 3" />
        {ticks.map(tick => <g key={tick}>
          <text x={x(tick)} y={M.top + side + 14} fontSize={11} textAnchor="middle" className="fill-muted-foreground-1 tabular-nums">{tick}</text>
          <text x={M.left - 6} y={y(tick) + 4} fontSize={11} textAnchor="end" className="fill-muted-foreground-1 tabular-nums">{tick}</text>
        </g>)}
        <text x={M.left + side / 2} y={M.top + side + 30} fontSize={11} textAnchor="middle" className="fill-muted-foreground-1">{snippet(data.a, Math.floor(side / 8))}</text>
        <text transform={`translate(${M.left - 28} ${M.top + side / 2}) rotate(-90)`} fontSize={11} textAnchor="middle" className="fill-muted-foreground-1">{snippet(data.b, Math.floor(side / 8))}</text>
        {data.points.map(point => <circle key={point.key} cx={x(point.x)} cy={y(point.y)} r={4} strokeWidth={1.5} fillOpacity={0.8} className={cn("stroke-card", point.x === point.y ? "fill-muted-foreground-1" : point.x > point.y ? BLUE.fill : "fill-(--success-ink)")}>
          <title>{`${point.label}: ${data.a} ${fixed2(point.x)}, ${data.b} ${fixed2(point.y)}`}</title>
        </circle>)}
      </svg>
    </div>
    <figcaption className="flex flex-wrap gap-x-4 break-all text-xs text-muted-foreground-1 tabular-nums"><span>{data.a} higher {better.a}</span><span>{data.b} higher {better.b}</span><span>equal {data.points.length - better.a - better.b}</span></figcaption>
  </figure>;
}

/** Monospace block for replies, tool calls and YAML. Wraps at spaces; only an unbroken token longer than the line is split. */
export function TextBlock({ children, className }: { children: ReactNode; className?: string }) {
  return <pre className={cn("max-h-96 overflow-auto rounded-(--radius-control) border-[0.5px] border-border-1 bg-muted/40 p-3 font-mono text-xs leading-5 whitespace-pre-wrap break-words text-foreground", className)}>{children}</pre>;
}

/** Shared outer frame of the red team pages: the route is `full` (like Findings), so the page owns its scrolling. */
export function RedteamFrame({ children }: { children: ReactNode }) {
  return <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
    <div className="flex w-full min-w-0 flex-col gap-6 pb-12">{children}</div>
  </div>;
}

/** A disabled control with the reason on hover and focus (a disabled button gets no pointer events, so the wrapper carries the tooltip). */
export function WithReason({ reason, children }: { reason: string | undefined; children: ReactElement }) {
  if (!reason) return children;
  return <Tooltip content={reason}><span tabIndex={0} data-disabled-reason="" className="inline-flex rounded-[var(--radius-button)] outline-none focus-visible:outline-ring-inset">{children}<span className="sr-only">{reason}</span></span></Tooltip>;
}
