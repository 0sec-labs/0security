import { ChevronDown } from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { PageHeader } from "@/components/page-shell";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState, ErrorState, LoadingState } from "@/components/state-panel";
import { ApiError, errorText } from "@/lib/api-error";
import { displayTime } from "@/lib/display-time";
import { usePendingGate } from "@/lib/pending-gate";
import { cn } from "@/lib/utils";
import { RedteamFrame, TextBlock } from "@/redteam/components";
import { missingPrompt, short, useCommitPrompt, usePromptDiff, usePromptHistory, usePromptResults, usePrompts, useRollback, useSetLabel, type PromptHistory, type VersionScore } from "@/prompts/api";
import { StatusBadge } from "@/ui/components/status-badge";
import { toast } from "@/ui/components/toast";
import { Disclosure } from "@/ui/components/disclosure";
import { NotFound } from "@/ui/components/not-found";
import { CapyThreadListIcon } from "@/ui/icons/capy";

const LABEL = /^[a-z][a-z0-9_-]{0,31}$/;
const percent = (value: number | null): string => (value === null ? "n/a" : `${Math.round(value * 100)}%`);

/** `/prompts`: prompt files of the project folder with their working version and labels. */
export function PromptsPage() {
  const query = usePrompts();
  const loading = usePendingGate(query.isLoading);
  return <>
    <PageHeader title="Prompt files" summary="Versions and labels for prompts in this project." />
    <div className="flex min-w-0 flex-col gap-6">
      {query.error ? <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        : loading || !query.data ? <LoadingState label="Loading prompts" />
        : query.data.prompts.length === 0 ? <>
          <EmptyState icon={<CapyThreadListIcon />} title="No prompts yet" />
          <Disclosure className="group rounded-md border border-border-1" triggerClassName="flex w-full items-center justify-between p-4 text-sm font-medium" contentClassName="px-4 pb-4"
            summary={<>Add a prompt from the CLI<ChevronDown aria-hidden="true" className="size-4 -rotate-90 group-data-[expanded]:rotate-0" /></>}>
            <TextBlock>{"0security prompts init\n0security prompts label support-reply current production"}</TextBlock>
          </Disclosure>
        </>
        : <Card className="p-0">
          <Table>
            <TableHeader><TableRow><TableHead>Prompt</TableHead><TableHead>Working file</TableHead><TableHead>Versions</TableHead><TableHead>Labels</TableHead></TableRow></TableHeader>
            <TableBody>
              {query.data.prompts.map(prompt => <TableRow key={prompt.name}>
                <TableCell><Link className="font-medium underline-offset-2 hover:underline" to={`/prompts/${encodeURIComponent(prompt.name)}`}>{prompt.name}</Link>{prompt.description ? <p className="text-xs text-muted-foreground">{prompt.description}</p> : null}</TableCell>
                <TableCell>{prompt.problems ? <StatusBadge tone="danger">invalid</StatusBadge> : prompt.current ? <span className="font-mono text-xs">{short(prompt.current)}{prompt.recorded ? "" : " (not committed)"}</span> : <span className="text-muted-foreground">none</span>}</TableCell>
                <TableCell>{prompt.versions}</TableCell>
                <TableCell><div className="flex flex-wrap gap-1">{Object.entries(prompt.labels).map(([label, version]) => <StatusBadge key={label} tone="info">{label} {short(version)}</StatusBadge>)}</div></TableCell>
              </TableRow>)}
            </TableBody>
          </Table>
        </Card>}
    </div>
  </>;
}

/** `/prompts/:name`: versions, labels (promote and roll back), a diff between two versions, and eval scores per version. */
export function PromptPage() {
  const name = useParams().name ?? "";
  const history = usePromptHistory(name);
  const results = usePromptResults(name);
  const commit = useCommitPrompt(name);
  const loading = usePendingGate(history.isLoading);
  const scores = useMemo(() => new Map((results.data?.versions ?? []).map(score => [score.version, score])), [results.data]);
  const data = history.data;
  const actions = data?.current && !data.recorded
    ? <Button size="sm" disabled={commit.isPending} onClick={() => commit.mutate(undefined, { onSuccess: answer => toast({ kind: "success", title: `Recorded ${short(answer.version)}` }), onError: e => toast({ kind: "error", title: "Not recorded", description: errorText(e, "Could not record the version.") }) })}>Record working file</Button>
    : null;
  return <RedteamFrame>
    <PageHeader title={name} actions={data && missingPrompt(data) ? null : actions} summary={data?.current ? `Working file ${short(data.current)}${data.recorded ? "" : " (not recorded yet)"}` : undefined} />
    <div className="flex min-w-0 flex-col gap-6 px-6">
      {history.error instanceof ApiError && history.error.status === 404 ? <NotFound section="prompts">{`There is no prompt file named ${name}.`}</NotFound>
        : history.error ? <ErrorState error={history.error} onRetry={() => void history.refetch()} />
        : loading || !data ? <LoadingState label="Loading versions" />
        : missingPrompt(data) ? <NotFound section="prompts">{`There is no prompt file named ${name}.`}</NotFound>
        : <>
          {data.problems.length ? <Card className="gap-2 p-4"><p className="text-sm font-medium">The working file has problems</p><TextBlock>{data.problems.join("\n")}</TextBlock></Card> : null}
          <Labels name={name} history={data} />
          <Versions history={data} scores={scores} />
          <Compare name={name} history={data} />
          {results.data && results.data.versions.length === 0 ? <p className="text-sm text-muted-foreground">No saved eval run used this prompt yet. Reference it from redteam.yaml with <span className="font-mono">ref: {name}:production</span> and run the evals.</p> : null}
        </>}
    </div>
  </RedteamFrame>;
}

function Labels({ name, history }: { name: string; history: PromptHistory }) {
  const setLabel = useSetLabel(name); const rollback = useRollback(name);
  const versions = history.versions.map(v => v.version);
  const [label, setLabelText] = useState("production");
  const [version, setVersion] = useState(history.current ?? versions[0] ?? "");
  const choices = [...(history.current && !versions.includes(history.current) ? [{ value: history.current, label: `${short(history.current)} (working file)` }] : []), ...versions.map(v => ({ value: v, label: `${short(v)}${v === history.current ? " (working file)" : ""}` }))];
  const promote = () => setLabel.mutate({ label, version: version === history.current && !history.recorded ? "current" : version }, {
    onSuccess: answer => toast({ kind: "success", title: answer.changed ? `${label} now points at ${short(answer.version)}` : `${label} already points at ${short(answer.version)}` }),
    onError: e => toast({ kind: "error", title: "Label not moved", description: errorText(e, "Could not move the label.") }),
  });
  const back = (which: string) => rollback.mutate(which, {
    onSuccess: answer => toast({ kind: "success", title: `${which} rolled back to ${short(answer.version)}` }),
    onError: e => toast({ kind: "error", title: "Not rolled back", description: errorText(e, "Could not roll back.") }),
  });
  const labels = Object.entries(history.labels).sort(([a], [b]) => a.localeCompare(b));
  return <Card className="gap-4 p-5">
    <p className="text-sm font-medium">Labels</p>
    {labels.length ? <div className="flex flex-col gap-2">{labels.map(([which, at]) => <div key={which} className="flex flex-wrap items-center gap-3 text-sm">
      <StatusBadge tone="info">{which}</StatusBadge><span className="font-mono text-xs">{short(at)}</span>
      <Button size="sm" variant="ghost" disabled={rollback.isPending} onClick={() => back(which)}>Roll back</Button>
    </div>)}</div> : <p className="text-sm text-muted-foreground">No labels yet. Apps and evals can read a label such as <span className="font-mono">{name}:production</span>.</p>}
    {choices.length ? <div className="flex flex-wrap items-end gap-2">
      <Input aria-label="Label" className="w-40" value={label} onChange={event => setLabelText(event.target.value.trim())} />
      <Select aria-label="Version" className="w-64" value={version} onValueChange={setVersion} options={choices} />
      <Button size="sm" disabled={!LABEL.test(label) || !version || setLabel.isPending} onClick={promote}>Point label here</Button>
    </div> : null}
  </Card>;
}

function Versions({ history, scores }: { history: PromptHistory; scores: Map<string, VersionScore> }) {
  if (!history.versions.length) return <p className="text-sm text-muted-foreground">No versions recorded yet. Record the working file to start the history.</p>;
  return <Card className="p-0">
    <Table>
      <TableHeader><TableRow><TableHead>Version</TableHead><TableHead>Recorded</TableHead><TableHead>Labels</TableHead><TableHead>Eval pass rate</TableHead></TableRow></TableHeader>
      <TableBody>
        {history.versions.map(row => {
          const score = scores.get(row.version);
          return <TableRow key={row.version}>
            <TableCell className="font-mono text-xs">{short(row.version)}{row.version === history.current ? <span className="ml-2 font-sans text-muted-foreground">working file</span> : null}</TableCell>
            <TableCell className="text-xs">{displayTime(row.at)}{row.by ? ` by ${row.by}` : ""}</TableCell>
            <TableCell><div className="flex flex-wrap gap-1">{row.labels.map(label => <StatusBadge key={label} tone="info">{label}</StatusBadge>)}</div></TableCell>
            <TableCell className="text-xs">{score ? `${percent(score.passRate)} (${score.pass}/${score.total} in ${score.runs.length} run${score.runs.length === 1 ? "" : "s"})` : "not evaluated"}</TableCell>
          </TableRow>;
        })}
      </TableBody>
    </Table>
  </Card>;
}

function Compare({ name, history }: { name: string; history: PromptHistory }) {
  const options = [
    ...(history.current ? [{ value: "current", label: "working file" }] : []),
    ...Object.keys(history.labels).sort().map(label => ({ value: label, label: `label ${label}` })),
    ...history.versions.map(v => ({ value: v.version, label: short(v.version) })),
  ];
  const [a, setA] = useState(Object.keys(history.labels).includes("production") ? "production" : options[1]?.value ?? "current");
  const [b, setB] = useState("current");
  const diff = usePromptDiff(name, a, b, options.length > 1);
  if (options.length < 2) return null;
  return <Card className="gap-3 p-5">
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="font-medium">Compare</span>
      <Select aria-label="Before" className="w-56" value={a} onValueChange={setA} options={options} />
      <span>with</span>
      <Select aria-label="After" className="w-56" value={b} onValueChange={setB} options={options} />
    </div>
    {diff.error ? <p className="text-sm text-danger">{errorText(diff.error, "Could not compare.")}</p>
      : !diff.data ? <LoadingState label="Comparing" />
      : !diff.data.changed ? <p className="text-sm text-muted-foreground">No difference.</p>
      : <>
        <pre className="max-h-96 overflow-auto rounded-(--radius-control) border-[0.5px] border-border-1 bg-muted/40 p-3 font-mono text-xs leading-5 whitespace-pre-wrap break-words">
          {diff.data.template.map((line, index) => <div key={index} className={cn(line.op === "add" && "bg-success/15", line.op === "remove" && "bg-danger/15 line-through decoration-danger/40")}>{line.op === "add" ? "+ " : line.op === "remove" ? "- " : "  "}{line.text}</div>)}
        </pre>
        {diff.data.fields.length ? <ul className="text-xs">{diff.data.fields.map(change => <li key={change.field}><span className="font-mono">{change.field}</span>: {change.before ?? "(none)"} → {change.after ?? "(none)"}</li>)}</ul> : null}
      </>}
  </Card>;
}
