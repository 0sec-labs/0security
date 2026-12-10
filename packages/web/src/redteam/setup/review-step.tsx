import { errorText } from "@/lib/api-error";
import { StatTiles, TextBlock } from "../components";
import { Section } from "./fields";
import type { BuilderPreview } from "./types";

export function ReviewStep({ preview, pending, error, warnings }: { preview: BuilderPreview | undefined; pending: boolean; error: unknown; warnings: string[] }) {
  const all = [...warnings, ...(preview?.warnings ?? [])];
  const tests = [...(preview?.tests ?? []), ...(preview?.chatTests ?? [])];
  return <div className="flex flex-col gap-6">
    {error ? <div role="alert" className="rounded-(--radius-control) border-[0.5px] border-destructive/40 bg-destructive/5 p-3 text-sm whitespace-pre-wrap break-words text-destructive">{errorText(error, "Config is not valid.")}</div> : null}
    {pending && !preview ? <p className="text-sm text-muted-foreground-1">Planning…</p> : null}
    {preview ? <StatTiles items={[
      { label: "Planned runs", value: preview.total ?? tests.length },
      { label: "Agent tests", value: preview.tests.length },
      { label: "Reply tests", value: preview.chatTests?.length ?? 0 },
      { label: "Strategies", value: preview.strategies?.length ?? 1 },
      { label: "Targets", value: preview.targets ?? 1 },
    ]} /> : null}
    {all.length ? <Section title={`Warnings (${all.length})`}>
      <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground-1">{all.map((warning, index) => <li key={index} className="break-words">{warning}</li>)}</ul>
    </Section> : null}
    {tests.length ? <Section title={`Tests (${tests.length})`}><TextBlock className="max-h-64">{tests.join("\n")}</TextBlock></Section> : null}
    {preview?.yaml ? <Section title="YAML"><TextBlock>{preview.yaml}</TextBlock></Section> : null}
  </div>;
}
