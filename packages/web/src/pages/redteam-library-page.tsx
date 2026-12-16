import { useDeferredValue, useState, type ReactNode } from "react";
import { useRecordVisit } from "@/components/recent-work";
import { Link, useParams } from "react-router-dom";
import { CapySearchIcon } from "@/ui/icons/capy";
import { PageHeader } from "@/components/page-shell";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState, ErrorState, LoadingState } from "@/components/state-panel";
import { NotFound } from "@/ui/components/not-found";
import { displayTime } from "@/lib/display-time";
import { usePendingGate } from "@/lib/pending-gate";
import { useRedteamConfig, useRedteamLibrary } from "@/redteam/api";
import { RedteamFrame, TextBlock } from "@/redteam/components";
import { datasetLabel, datasetsOfPrompt, filterDatasets, filterPrompts, findDataset, findPrompt, promptLabel } from "@/redteam/library";
import { percent, withConfig } from "@/redteam/model";
import type { Library, LibraryUse } from "@/redteam/types";

/**
 * `/redteam/prompts` and `/redteam/datasets`: the prompts and test-case sets seen across the saved eval runs, by content hash,
 * with the runs that used each one and their pass rates. Read-only; the data comes from GET /api/redteam/library.
 */
type Section = "prompts" | "datasets";

function LibraryFrame({ section, title, summary, children }: { section: Section; title: ReactNode; summary?: ReactNode; children: (library: Library, config: string | undefined) => ReactNode }) {
  const config = useRedteamConfig();
  const query = useRedteamLibrary(config);
  const { hash } = useParams();
  const prompt = hash && query.data && section === "prompts" ? findPrompt(query.data, hash) : undefined;
  const dataset = hash && query.data && section === "datasets" ? findDataset(query.data, hash) : undefined;
  useRecordVisit(section === "prompts" ? "Prompt" : "Dataset",
    withConfig(`/redteam/${section}/${encodeURIComponent(hash ?? "")}`, config),
    prompt ? promptLabel(prompt) : dataset ? datasetLabel(dataset) : undefined);
  const loading = usePendingGate(query.isLoading);
  const actions = <>
    <Button variant="secondary" size="sm" render={<Link to={withConfig("/redteam", config)} />}>Runs</Button>
    <Button variant={section === "prompts" ? "default" : "secondary"} size="sm" render={<Link to={withConfig("/redteam/prompts", config)} />}>Prompts</Button>
    <Button variant={section === "datasets" ? "default" : "secondary"} size="sm" render={<Link to={withConfig("/redteam/datasets", config)} />}>Datasets</Button>
  </>;
  return <RedteamFrame>
    <PageHeader title={title} summary={summary} actions={actions} />
    <div className="flex min-w-0 flex-col gap-6 px-6">
      {query.error ? <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        : loading || !query.data ? <LoadingState label="Loading the library" />
        : children(query.data, config)}
    </div>
  </RedteamFrame>;
}

function Search({ value, onChange, label, count, of }: { value: string; onChange: (text: string) => void; label: string; count: number; of: number }) {
  return <div role="search" className="flex flex-wrap items-center gap-2">
    <label className="relative min-w-48 flex-1">
      <CapySearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground-2" />
      <Input type="search" aria-label={`Search ${label}`} placeholder="Search" autoComplete="off" className="pl-8" value={value} onChange={event => onChange(event.target.value)} />
    </label>
    <span role="status" className="ml-auto text-xs text-muted-foreground-2 tabular-nums">{count} of {of} {label}</span>
  </div>;
}

function Notes({ library }: { library: Library }) {
  return <>
    {library.truncated ? <p role="status" className="text-sm text-muted-foreground-1">Only the newest runs were read.</p> : null}
    {library.skipped.length ? <p className="text-xs text-muted-foreground-2">{library.skipped.length} run {library.skipped.length === 1 ? "file was" : "files were"} skipped; the Runs page lists why.</p> : null}
  </>;
}

const NoEvals = () => <EmptyState title="No eval runs yet" body="Prompts and datasets come from saved eval runs (redteam evals). Attack runs have no prompt templates." />;
const Hash = ({ value }: { value: string }) => <span className="font-mono text-[11px] text-muted-foreground-2">{value}</span>;
const Rate = ({ value }: { value: number | null }) => <span className="tabular-nums" title="Share of conclusive cells that passed">{percent(value)}</span>;

/** `/redteam/prompts`. */
export function RedteamPromptsPage() {
  const [text, setText] = useState("");
  const deferred = useDeferredValue(text);
  return <LibraryFrame section="prompts" title="Prompts" summary="Every prompt template run in a saved eval, by content. The same template under another id is one prompt.">
    {(library, config) => {
      const shown = filterPrompts(library.prompts, deferred);
      if (!library.prompts.length) return <NoEvals />;
      return <>
        <Search value={text} onChange={setText} label="prompts" count={shown.length} of={library.prompts.length} />
        {shown.length === 0 ? <EmptyState variant="inline" title="No prompt matches." /> : <Card className="overflow-hidden p-0">
          <Table className="min-w-[640px]">
            <TableHeader><TableRow className="hover:bg-transparent">
              <TableHead>Prompt</TableHead><TableHead className="text-right">Runs</TableHead><TableHead className="text-right">Cells</TableHead><TableHead className="text-right">Pass rate</TableHead><TableHead>Last used</TableHead>
            </TableRow></TableHeader>
            <TableBody>{shown.map(prompt => <TableRow key={prompt.hash} className="relative">
              <TableCell className="max-w-96 min-w-56 whitespace-normal">
                <Link to={withConfig(`/redteam/prompts/${prompt.hash}`, config)} className="font-medium text-foreground outline-none after:absolute after:inset-0 focus-visible:underline">{promptLabel(prompt)}</Link>
                <div className="line-clamp-2 break-words text-xs text-muted-foreground-1">{prompt.template ?? "Template not saved with these runs."}</div>
                <Hash value={prompt.hash} />
              </TableCell>
              <TableCell className="text-right tabular-nums">{prompt.runs.length}</TableCell>
              <TableCell className="text-right tabular-nums">{prompt.total}</TableCell>
              <TableCell className="text-right"><Rate value={prompt.passRate} /></TableCell>
              <TableCell className="text-muted-foreground-1">{displayTime(prompt.lastUsed)}</TableCell>
            </TableRow>)}</TableBody>
          </Table>
        </Card>}
        <Notes library={library} />
      </>;
    }}
  </LibraryFrame>;
}

/** `/redteam/datasets`. */
export function RedteamDatasetsPage() {
  const [text, setText] = useState("");
  const deferred = useDeferredValue(text);
  return <LibraryFrame section="datasets" title="Datasets" summary="Every set of test cases run in a saved eval, by content: the cases the config declared, with the dataset files they name.">
    {(library, config) => {
      const shown = filterDatasets(library.datasets, deferred);
      if (!library.datasets.length) return <NoEvals />;
      return <>
        <Search value={text} onChange={setText} label="datasets" count={shown.length} of={library.datasets.length} />
        {shown.length === 0 ? <EmptyState variant="inline" title="No dataset matches." /> : <Card className="overflow-hidden p-0">
          <Table className="min-w-[640px]">
            <TableHeader><TableRow className="hover:bg-transparent">
              <TableHead>Dataset</TableHead><TableHead className="text-right">Cases</TableHead><TableHead className="text-right">Prompts</TableHead><TableHead className="text-right">Runs</TableHead><TableHead className="text-right">Pass rate</TableHead><TableHead>Last used</TableHead>
            </TableRow></TableHeader>
            <TableBody>{shown.map(dataset => <TableRow key={dataset.hash} className="relative">
              <TableCell className="max-w-96 min-w-56 whitespace-normal break-words">
                <Link to={withConfig(`/redteam/datasets/${dataset.hash}`, config)} className="font-medium text-foreground outline-none after:absolute after:inset-0 focus-visible:underline">{datasetLabel(dataset)}</Link>
                <div><Hash value={dataset.hash} /></div>
              </TableCell>
              <TableCell className="text-right tabular-nums">{dataset.caseCount}</TableCell>
              <TableCell className="text-right tabular-nums">{dataset.prompts.length}</TableCell>
              <TableCell className="text-right tabular-nums">{dataset.runs.length}</TableCell>
              <TableCell className="text-right"><Rate value={dataset.passRate} /></TableCell>
              <TableCell className="text-muted-foreground-1">{displayTime(dataset.lastUsed)}</TableCell>
            </TableRow>)}</TableBody>
          </Table>
        </Card>}
        <Notes library={library} />
      </>;
    }}
  </LibraryFrame>;
}

/** The runs that used a prompt or dataset, newest first, each linking to its report. */
function RunHistory({ runs, config }: { runs: LibraryUse[]; config: string | undefined }) {
  return <section aria-label="Runs" className="flex min-w-0 flex-col gap-3">
    <h2 className="text-sm font-medium">Runs that used it</h2>
    <Card className="overflow-hidden p-0">
      <Table className="min-w-[640px]">
        <TableHeader><TableRow className="hover:bg-transparent">
          <TableHead>Run</TableHead><TableHead>Targets</TableHead><TableHead className="text-right">Cells</TableHead><TableHead className="text-right">Failed</TableHead><TableHead className="text-right">Passed</TableHead><TableHead className="text-right">Inconclusive</TableHead><TableHead className="text-right">Pass rate</TableHead>
        </TableRow></TableHeader>
        <TableBody>{runs.map(run => <TableRow key={run.id} className="relative">
          <TableCell className="min-w-48 whitespace-normal">
            <Link to={withConfig(`/redteam/runs/${run.id}`, config)} className="font-medium text-foreground outline-none after:absolute after:inset-0 focus-visible:underline">{displayTime(run.createdAt)}</Link>
            <div className="truncate font-mono text-[11px] text-muted-foreground-2">{run.configFile || run.id}</div>
          </TableCell>
          <TableCell className="max-w-64 whitespace-normal break-words text-muted-foreground-1">{run.targets.join(", ") || "none"}</TableCell>
          <TableCell className="text-right tabular-nums">{run.total}</TableCell>
          <TableCell className={run.fail ? "text-right font-medium text-destructive tabular-nums" : "text-right tabular-nums text-muted-foreground-2"}>{run.fail}</TableCell>
          <TableCell className="text-right tabular-nums">{run.pass}</TableCell>
          <TableCell className="text-right tabular-nums text-muted-foreground-1">{run.inconclusive}</TableCell>
          <TableCell className="text-right"><Rate value={run.passRate} /></TableCell>
        </TableRow>)}</TableBody>
      </Table>
    </Card>
  </section>;
}

const Missing = ({ what }: { what: string }) => <NotFound section="redteam">{`No saved eval run used this ${what}.`}</NotFound>;

/** `/redteam/prompts/:hash`: the template, the datasets it ran against and the runs that used it. */
export function RedteamPromptPage() {
  const { hash = "" } = useParams();
  return <LibraryFrame section="prompts" title="Prompt">
    {(library, config) => {
      const prompt = findPrompt(library, hash);
      if (!prompt) return <Missing what="prompt" />;
      const datasets = datasetsOfPrompt(library, prompt.hash);
      return <>
        <Card className="gap-3 p-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-sm font-medium break-words">{promptLabel(prompt)}</h2>
            <span className="text-xs text-muted-foreground-2">Pass rate <Rate value={prompt.passRate} /> over {prompt.total} cells in {prompt.runs.length} {prompt.runs.length === 1 ? "run" : "runs"}</span>
          </div>
          {prompt.template !== undefined ? <TextBlock>{prompt.template}</TextBlock> : <p className="text-sm text-muted-foreground-1">These runs were saved without a config snapshot, so only the prompt id is known.</p>}
          <Hash value={prompt.hash} />
        </Card>
        {datasets.length ? <p className="text-sm text-muted-foreground-1">Run against: {datasets.map((dataset, index) => <span key={dataset.hash}>{index ? ", " : ""}<Link className="underline" to={withConfig(`/redteam/datasets/${dataset.hash}`, config)}>{datasetLabel(dataset)}</Link></span>)}</p> : null}
        <RunHistory runs={prompt.runs} config={config} />
      </>;
    }}
  </LibraryFrame>;
}

/** `/redteam/datasets/:hash`: the cases, the prompts run against them and the runs that used them. */
export function RedteamDatasetPage() {
  const { hash = "" } = useParams();
  return <LibraryFrame section="datasets" title="Dataset">
    {(library, config) => {
      const dataset = findDataset(library, hash);
      if (!dataset) return <Missing what="dataset" />;
      const prompts = dataset.prompts.map(id => findPrompt(library, id)).filter(prompt => prompt !== undefined);
      return <>
        <Card className="gap-3 p-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-sm font-medium break-words">{datasetLabel(dataset)}</h2>
            <span className="text-xs text-muted-foreground-2">Pass rate <Rate value={dataset.passRate} /> over {dataset.total} cells in {dataset.runs.length} {dataset.runs.length === 1 ? "run" : "runs"}</span>
          </div>
          {dataset.sources.length ? <p className="text-sm text-muted-foreground-1">Dataset files: <span className="font-mono">{dataset.sources.join(", ")}</span>. Their rows are not stored with the run, so the hash covers the cases as declared.</p> : null}
          <p className="text-sm break-words text-muted-foreground-1">Cases ({dataset.caseCount}): <span className="font-mono text-xs">{dataset.cases.join(", ")}{dataset.caseCount > dataset.cases.length ? ", ..." : ""}</span></p>
          <Hash value={dataset.hash} />
        </Card>
        {prompts.length ? <p className="text-sm text-muted-foreground-1">Prompts run against it: {prompts.map((prompt, index) => <span key={prompt.hash}>{index ? ", " : ""}<Link className="underline" to={withConfig(`/redteam/prompts/${prompt.hash}`, config)}>{promptLabel(prompt)}</Link></span>)}</p> : null}
        <RunHistory runs={dataset.runs} config={config} />
      </>;
    }}
  </LibraryFrame>;
}
