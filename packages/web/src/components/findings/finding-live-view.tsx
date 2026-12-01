import { liveVerdictView } from "./finding-live";

/** Detail section for the live check against a running preview. A miss is shown as not reproduced, never as a false positive. */
export function LiveVerdictSection({ live }: { live: unknown }) {
  const view = liveVerdictView(live);
  if (!view) return null;
  return (
    <section aria-label="Live check" data-live-verdict={view.verdict} className="flex max-w-4xl flex-col gap-2">
      <h3 className="text-xs font-medium text-muted-foreground-1">Live check</h3>
      <p className="text-[13px] leading-6 text-muted-foreground-1"><span className="font-medium text-foreground">{view.line}.</span> {view.note}</p>
    </section>
  );
}
