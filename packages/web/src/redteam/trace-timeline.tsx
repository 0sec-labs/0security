import { useState } from "react";
import { Check, Copy, Download } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { useRedteamConfig, useRedteamTrace } from "./api";
import { spanDuration, timeline, traceFileName, traceJson, type TimelineSpan, type TraceDocument } from "./trace";

const BAR: Record<TimelineSpan["status"], string> = { ok: "bg-success/70", error: "bg-destructive/80", unset: "bg-muted-foreground-3" };
const STATUS_WORD: Record<TimelineSpan["status"], string> = { ok: "ok", error: "error", unset: "unset" };

/** The trace id of one result with a copy button. The id is the one the OTLP export gives the same result. */
export function TraceId({ traceId }: { traceId: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(traceId); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { setCopied(false); }
  };
  return <span className="inline-flex max-w-full min-w-0 items-center gap-1">
    <code className="truncate font-mono text-xs" title={traceId}>{traceId}</code>
    <Button type="button" variant="ghost" size="icon-xs" aria-label={copied ? "Trace ID copied" : "Copy trace ID"} onClick={() => void copy()}>
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
    </Button>
  </span>;
}

/** Spans as a waterfall: indented by depth, a bar per span inside the whole trace, attributes behind a disclosure. Text only. */
export function TraceTimeline({ spans }: { spans: readonly TimelineSpan[] }) {
  if (!spans.length) return <p className="text-xs text-muted-foreground-2">This trace has no spans.</p>;
  return <ol aria-label="Trace timeline" className="flex flex-col rounded-(--radius-control) border-[0.5px] border-border-1">
    {spans.map(span => <li key={span.spanId} className="border-b-[0.5px] border-border-1 last:border-0">
      <details className="group">
        <summary className="grid cursor-pointer grid-cols-[minmax(0,14rem)_minmax(0,1fr)_4.5rem] items-center gap-3 px-3 py-1.5 text-xs hover:bg-[var(--surface-hover)]">
          <span className="flex min-w-0 items-center gap-1.5" style={{ paddingLeft: `${Math.min(span.depth, 6) * 0.75}rem` }}>
            {span.kind ? <span className="shrink-0 rounded-sm bg-muted px-1 font-mono text-[10px] text-muted-foreground-1">{span.kind}</span> : null}
            <span className="truncate" title={span.name}>{span.name}</span>
          </span>
          <span className="relative h-2 min-w-0 rounded-full bg-muted/60" aria-hidden="true">
            <span className={cn("absolute inset-y-0 rounded-full", BAR[span.status])} style={{ left: `${span.offset}%`, width: `max(2px, ${span.width}%)` }} />
          </span>
          <span className={cn("text-right tabular-nums", span.status === "error" ? "text-destructive" : "text-muted-foreground-2")}>{spanDuration(span.durationMs)}</span>
        </summary>
        <dl className="grid grid-cols-[minmax(0,12rem)_minmax(0,1fr)] gap-x-3 gap-y-1 bg-muted/30 px-3 py-2 text-xs">
          <dt className="text-muted-foreground-2">status</dt><dd className="break-words">{STATUS_WORD[span.status]}{span.statusMessage ? ` (${span.statusMessage})` : ""}</dd>
          <dt className="text-muted-foreground-2">span id</dt><dd className="font-mono break-all">{span.spanId}</dd>
          {span.attributes.map((item, index) => <div key={`${item.key}-${index}`} className="contents">
            <dt className="font-mono break-all text-muted-foreground-2">{item.key}</dt>
            <dd className="max-h-40 overflow-y-auto font-mono break-words whitespace-pre-wrap">{item.value}</dd>
          </div>)}
        </dl>
      </details>
    </li>)}
  </ol>;
}

function saveTrace(trace: TraceDocument, runId: string, traceId: string): void {
  const url = URL.createObjectURL(new Blob([traceJson(trace)], { type: "application/json" }));
  const link = document.createElement("a"); link.href = url; link.download = traceFileName(runId, traceId); link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * One result's trace in the cell sheet: the trace id, a button that loads the timeline from the run file, and a JSON download of
 * the same OTLP spans. Nothing leaves the console: the spans are built by the local server from the saved run.
 */
export function TraceSection({ runId, traceId, realTiming = false }: { runId: string; traceId: string; /** The spans are the application's own (production traces), with their recorded times. */ realTiming?: boolean }) {
  const config = useRedteamConfig();
  const [open, setOpen] = useState(false);
  const trace = useRedteamTrace(runId, traceId, config, open);
  return <div className="flex flex-col gap-1.5">
    <div className="flex flex-wrap items-center gap-2">
      <h4 className="text-xs text-muted-foreground-2">Trace</h4>
      <TraceId traceId={traceId} />
      <span className="ml-auto flex items-center gap-1.5">
        <Button type="button" variant="outline" size="xs" aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? "Hide timeline" : "Show timeline"}</Button>
        {open && trace.data ? <Button type="button" variant="outline" size="xs" onClick={() => saveTrace(trace.data, runId, traceId)}><Download aria-hidden="true" />JSON</Button> : null}
      </span>
    </div>
    {open ? trace.isPending ? <p role="status" className="text-xs text-muted-foreground-2">Loading trace…</p>
      : trace.isError ? <p role="alert" className="text-xs text-destructive">{trace.error instanceof Error ? trace.error.message : "The trace could not be loaded."}</p>
        : <>
          <TraceTimeline spans={timeline(trace.data)} />
          <p className="text-[11px] text-muted-foreground-2">{realTiming ? "The application's own spans with the times it recorded (at most 60 per trace, attribute values clipped)." : "Run files record one latency per result, not per step, so steps are spread evenly inside it: read the bars as order, not timing."}</p>
        </> : null}
  </div>;
}
