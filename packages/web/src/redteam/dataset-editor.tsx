import { Fragment, useDeferredValue, useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Copy, Download, FilePlus2, Pencil, Plus, Trash2, Upload } from "lucide-react";
import { useRecordVisit } from "@/components/recent-work";
import { PageHeader } from "@/components/page-shell";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { EmptyState, ErrorState, LoadingState } from "@/components/state-panel";
import { ApiError, errorText } from "@/lib/api-error";
import { displayTime } from "@/lib/display-time";
import { usePendingGate } from "@/lib/pending-gate";
import { cn } from "@/lib/utils";
import { ConfirmDialog, FormDialog } from "@/ui/components/confirm-dialog";
import { NotFound } from "@/ui/components/not-found";
import { StatusBadge } from "@/ui/components/status-badge";
import { toast } from "@/ui/components/toast";
import { CapySearchIcon } from "@/ui/icons/capy";
import { useRedteamConfig } from "./api";
import { TextBlock } from "./components";
import {
  caseLabel, caseProblems, caseToForm, configLine, diffSummary, emptyCaseForm, EXPORT_FORMATS, filterCases, filterDatasetFiles, formToCase, IMPORT_ACCEPT,
  compareOptions, importFormatOf, nameFromFile, nameProblem, shortHash, varColumns, withCase, type CaseForm, type DatasetCase, type DatasetDocument, type DatasetHistory,
} from "./datasets";
import {
  useCreateDataset, useDatasetDiff, useDatasetDownload, useDatasetFile, useDatasetFiles, useDatasetHistory, useDeleteDataset, useDuplicateDataset,
  useImportDataset, useSaveDataset,
} from "./datasets-api";
import { withConfig } from "./model";
import { AddButton, patchAt, RemoveButton, removeAt } from "./setup/fields";
import { assertionOf } from "./setup/model";
import { useBuilderOptions } from "./setup/api";
import { AssertionRow } from "./setup/evals-editor";

/**
 * Datasets edited in the console: `.redteam/datasets/<name>.jsonl` next to the config, in the row form `redteam evals` reads. The list
 * sits on /redteam/datasets above the test sets seen in saved runs; /redteam/datasets/files/:name edits one dataset's cases, imports
 * and exports it, and shows its versions with a diff. Case content is user text and may come from a run: rendered as text only.
 */
export const datasetFileLink = (name: string, config: string | undefined): string => withConfig(`/redteam/datasets/files/${encodeURIComponent(name)}`, config);
const failed = (title: string) => (error: unknown) => toast({ kind: "error", title, description: errorText(error, "The request failed.") });

/** The dataset files list with New and Import, for the top of /redteam/datasets. */
export function DatasetFilesSection() {
  const config = useRedteamConfig();
  const query = useDatasetFiles(config);
  const [text, setText] = useState("");
  const deferred = useDeferredValue(text);
  const loading = usePendingGate(query.isLoading);
  const shown = query.data ? filterDatasetFiles(query.data.datasets, deferred) : [];
  return <section aria-label="Dataset files" className="flex min-w-0 flex-col gap-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-sm font-medium">Dataset files</h2>
      <div className="flex flex-wrap gap-2"><ImportDatasetButton config={config} /><NewDatasetButton config={config} /></div>
    </div>
    {query.error ? <ErrorState error={query.error} onRetry={() => void query.refetch()} />
      : loading || !query.data ? <LoadingState label="Loading dataset files" />
      : !query.data.datasets.length ? <p className="text-sm text-muted-foreground-1">No dataset files yet. Create one, import a CSV, JSON or JSONL file, or add a failing result from a run review. Each is saved as <span className="font-mono">.redteam/datasets/&lt;name&gt;.jsonl</span> next to the config, so <span className="font-mono">redteam evals</span> runs it in CI.</p>
      : <>
        {query.data.datasets.length > 5 ? <label className="relative min-w-48">
          <CapySearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground-2" />
          <Input type="search" aria-label="Search dataset files" placeholder="Search" autoComplete="off" className="pl-8" value={text} onChange={event => setText(event.target.value)} />
        </label> : null}
        <Card className="overflow-hidden p-0">
          <Table className="min-w-[560px]">
            <TableHeader><TableRow className="hover:bg-transparent"><TableHead>Dataset</TableHead><TableHead className="text-right">Cases</TableHead><TableHead className="text-right">Versions</TableHead><TableHead>Used by</TableHead></TableRow></TableHeader>
            <TableBody>{shown.map(item => <TableRow key={item.name} className="relative">
              <TableCell className="min-w-56 whitespace-normal">
                <Link to={datasetFileLink(item.name, config)} className="font-medium text-foreground outline-none after:absolute after:inset-0 focus-visible:underline">{item.name}</Link>
                <div className="font-mono text-[11px] text-muted-foreground-2">{item.path}{item.hash ? ` · ${shortHash(item.hash)}` : ""}</div>
                {item.problem ? <p className="text-xs text-destructive">{item.problem}</p> : null}
              </TableCell>
              <TableCell className="text-right tabular-nums">{item.cases}</TableCell>
              <TableCell className="text-right tabular-nums">{item.versions}</TableCell>
              <TableCell className="text-muted-foreground-1">{item.usedBy.length ? <span className="font-mono text-xs">{item.usedBy.join(", ")}</span> : "not in the config"}</TableCell>
            </TableRow>)}</TableBody>
          </Table>
        </Card>
      </>}
  </section>;
}

function NewDatasetButton({ config }: { config: string | undefined }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const create = useCreateDataset(config);
  const navigate = useNavigate();
  const problem = name ? nameProblem(name) : undefined;
  return <>
    <Button type="button" size="sm" onClick={() => { setName(""); create.reset(); setOpen(true); }}><FilePlus2 className="size-4" />New dataset</Button>
    <FormDialog open={open} onOpenChange={setOpen} pending={create.isPending} className="rounded-md sm:max-w-md" title="New dataset"
      description="An empty dataset file in .redteam/datasets next to the config. Add cases after it is created."
      submitLabel={create.isPending ? "Creating…" : "Create"} submitDisabled={!name || Boolean(problem)}
      error={(problem || create.error) && <p role="alert" className="text-sm text-destructive">{problem || errorText(create.error)}</p>}
      onSubmit={event => { event.preventDefault(); create.mutate({ name }, { onSuccess: answer => { setOpen(false); navigate(datasetFileLink(answer.name, config)); } }); }}>
      <label className="block space-y-2 text-sm"><span>Name</span><Input value={name} onChange={event => setName(event.target.value.trim())} placeholder="regression" className="font-mono" autoComplete="off" autoFocus disabled={create.isPending} /></label>
    </FormDialog>
  </>;
}

/** Import a CSV, TSV, JSON, JSONL or YAML file: as a new dataset, or (with `into`) appended to or replacing an existing one. */
function ImportDatasetButton({ config, into }: { config: string | undefined; into?: string }) {
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ text: string; format: string; fileName: string } | null>(null);
  const [name, setName] = useState(into ?? "");
  const [mode, setMode] = useState<"create" | "append" | "replace">(into ? "append" : "create");
  const upload = useImportDataset(config);
  const navigate = useNavigate();
  const choose = async (picked: File) => {
    const format = importFormatOf(picked.name);
    if (!format) { toast({ kind: "error", title: "Not imported", description: "Use a .csv, .tsv, .json, .jsonl or .yaml file." }); return; }
    if (picked.size > 1_000_000) { toast({ kind: "error", title: "Not imported", description: "The file is larger than 1 MB." }); return; }
    upload.reset();
    setName(into ?? nameFromFile(picked.name));
    setFile({ text: await picked.text(), format, fileName: picked.name });
  };
  const problem = nameProblem(name);
  return <>
    <input ref={input} type="file" className="hidden" accept={IMPORT_ACCEPT} aria-label="Import a dataset file"
      onChange={event => { const picked = event.currentTarget.files?.[0]; event.currentTarget.value = ""; if (picked) void choose(picked); }} />
    <Button type="button" variant="secondary" size="sm" onClick={() => input.current?.click()}><Upload className="size-4" />Import</Button>
    <FormDialog open={file !== null} onOpenChange={open => { if (!open) setFile(null); }} pending={upload.isPending} className="rounded-md sm:max-w-md"
      title={`Import ${file?.fileName ?? ""}`} description="Rows are read with the same column conventions as a dataset file in the config (expected, __tags, assert_<type>, __assert)."
      submitLabel={upload.isPending ? "Importing…" : "Import"} submitDisabled={Boolean(problem)}
      error={(problem || upload.error) && <p role="alert" className="text-sm text-destructive">{problem || errorText(upload.error)}</p>}
      onSubmit={event => {
        event.preventDefault();
        if (!file) return;
        upload.mutate({ name, format: file.format, text: file.text, mode }, {
          onSuccess: answer => { setFile(null); toast({ kind: "success", title: `Imported ${answer.imported} ${answer.imported === 1 ? "case" : "cases"}` }); if (!into) navigate(datasetFileLink(answer.name, config)); },
        });
      }}>
      {into ? <Select aria-label="Import mode" value={mode} onValueChange={value => setMode(value as typeof mode)} options={[{ value: "append", label: "Add the rows to the end" }, { value: "replace", label: "Replace every case" }]} />
        : <label className="block space-y-2 text-sm"><span>Dataset name</span><Input value={name} onChange={event => setName(event.target.value.trim())} className="font-mono" autoComplete="off" autoFocus disabled={upload.isPending} /></label>}
    </FormDialog>
  </>;
}

/** `/redteam/datasets/files/:name`: the cases with inline editing, import and export, and the version history. */
export function DatasetFilePage() {
  const { name = "" } = useParams();
  const config = useRedteamConfig();
  const query = useDatasetFile(name, config);
  useRecordVisit("Dataset", datasetFileLink(name, config), name);
  const loading = usePendingGate(query.isLoading);
  const doc = query.data;
  return <>
    <PageHeader title={name} summary={doc ? <><span className="font-mono">{doc.path}</span> · {doc.cases.length} {doc.cases.length === 1 ? "case" : "cases"} · {shortHash(doc.hash)}</> : undefined}
      actions={doc ? <FileActions doc={doc} config={config} /> : null} />
    <div className="flex min-w-0 flex-col gap-6">
      {query.error instanceof ApiError && query.error.status === 404 ? <NotFound section="redteam">{`There is no dataset file named ${name}.`}</NotFound>
        : query.error ? <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        : loading || !doc ? <LoadingState label="Loading the dataset" />
        : <>
          <RunFromCi doc={doc} />
          <Cases doc={doc} config={config} />
          <History name={name} config={config} />
        </>}
    </div>
  </>;
}

function FileActions({ doc, config }: { doc: DatasetDocument; config: string | undefined }) {
  const download = useDatasetDownload(doc.name, config);
  const duplicate = useDuplicateDataset(doc.name, config);
  const remove = useDeleteDataset(doc.name, config);
  const navigate = useNavigate();
  const [copyOpen, setCopyOpen] = useState(false);
  const [copyName, setCopyName] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const problem = copyName ? nameProblem(copyName) : undefined;
  return <div className="flex flex-wrap gap-2">
    <ImportDatasetButton config={config} into={doc.name} />
    <DropdownMenu>
      <DropdownMenu.Trigger render={<Button variant="outline" size="sm" />}><Download className="size-4" />Export</DropdownMenu.Trigger>
      <DropdownMenu.Content align="end">{EXPORT_FORMATS.map(([format, label]) => <DropdownMenu.Item key={format} onClick={() => { download(format).catch(failed("Not exported")); }}>{label}</DropdownMenu.Item>)}</DropdownMenu.Content>
    </DropdownMenu>
    <Button type="button" variant="outline" size="sm" onClick={() => { setCopyName(`${doc.name}-copy`.slice(0, 64)); duplicate.reset(); setCopyOpen(true); }}><Copy className="size-4" />Duplicate</Button>
    <Button type="button" variant="outline" size="sm" onClick={() => { remove.reset(); setDeleteOpen(true); }}><Trash2 className="size-4" />Delete</Button>
    <FormDialog open={copyOpen} onOpenChange={setCopyOpen} pending={duplicate.isPending} className="rounded-md sm:max-w-md" title="Duplicate dataset"
      submitLabel={duplicate.isPending ? "Copying…" : "Duplicate"} submitDisabled={!copyName || Boolean(problem)}
      error={(problem || duplicate.error) && <p role="alert" className="text-sm text-destructive">{problem || errorText(duplicate.error)}</p>}
      onSubmit={event => { event.preventDefault(); duplicate.mutate(copyName, { onSuccess: answer => { setCopyOpen(false); navigate(datasetFileLink(answer.name, config)); } }); }}>
      <label className="block space-y-2 text-sm"><span>New name</span><Input value={copyName} onChange={event => setCopyName(event.target.value.trim())} className="font-mono" autoComplete="off" autoFocus /></label>
    </FormDialog>
    <ConfirmDialog open={deleteOpen} onOpenChange={setDeleteOpen} title={`Delete ${doc.name}?`} destructive pending={remove.isPending} spinner confirmLabel="Delete"
      description={`${doc.path} and its version history are removed.${doc.usedBy.length ? ` The config still names it in case ${doc.usedBy.join(", ")}, so that case will fail until it is removed or the file is restored.` : ""}`}
      error={remove.error ? <p role="alert" className="text-sm text-destructive">{errorText(remove.error)}</p> : null}
      onConfirm={() => remove.mutate(undefined, { onSuccess: () => { setDeleteOpen(false); toast({ title: "Dataset deleted" }); navigate(withConfig("/redteam/datasets", config)); } })} />
  </div>;
}

function RunFromCi({ doc }: { doc: DatasetDocument }) {
  if (doc.usedBy.length) return <p className="text-sm text-muted-foreground-1">The config runs this dataset in case <span className="font-mono">{doc.usedBy.join(", ")}</span>; <span className="font-mono">redteam evals</span> reads the file as saved here.</p>;
  return <Card className="gap-2 p-4">
    <p className="text-sm">The config does not run this dataset yet. Add a case under <span className="font-mono">evals.cases</span>, with an assertion there or on each row:</p>
    <TextBlock>{configLine(doc.name)}</TextBlock>
  </Card>;
}

function Cases({ doc, config }: { doc: DatasetDocument; config: string | undefined }) {
  const save = useSaveDataset(doc.name, config);
  const [editing, setEditing] = useState<number | null>(null);
  const [text, setText] = useState("");
  const deferred = useDeferredValue(text);
  const shown = filterCases(doc.cases, deferred);
  const columns = varColumns(doc.cases);
  useEffect(() => { if (editing !== null && editing > doc.cases.length) setEditing(null); }, [doc.cases.length, editing]);
  const commit = (cases: DatasetCase[], note: string, after?: () => void) => save.mutate({ cases, baseHash: doc.hash, note }, {
    onSuccess: answer => { after?.(); if (answer.changed) toast({ kind: "success", title: "Saved", description: note }); },
    onError: error => toast({ kind: "error", title: "Not saved", description: error instanceof ApiError && error.status === 409 ? "The file changed since it was opened. Reload the page and apply the edit again." : errorText(error, "Could not save the dataset.") }),
  });
  const adding = editing === doc.cases.length;
  return <section aria-label="Cases" className="flex min-w-0 flex-col gap-3">
    <div className="flex flex-wrap items-center gap-2">
      <h2 className="text-sm font-medium">Cases</h2>
      {doc.cases.length > 5 ? <label className="relative ml-auto min-w-48">
        <CapySearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground-2" />
        <Input type="search" aria-label="Search cases" placeholder="Search" autoComplete="off" className="pl-8" value={text} onChange={event => setText(event.target.value)} />
      </label> : <span className="ml-auto" />}
      <Button type="button" size="sm" disabled={editing !== null || save.isPending} onClick={() => setEditing(doc.cases.length)}><Plus className="size-4" />Add case</Button>
    </div>
    {adding ? <CaseEditor initial={emptyCaseForm(columns)} saving={save.isPending} onCancel={() => setEditing(null)} onSave={next => commit(withCase(doc.cases, doc.cases.length, next), `added case ${doc.cases.length + 1}`, () => setEditing(null))} /> : null}
    {!doc.cases.length ? (adding ? null : <EmptyState variant="inline" title="No cases yet." />)
      : <Card className="overflow-hidden p-0">
        <Table className="min-w-[720px]">
          <TableHeader><TableRow className="hover:bg-transparent">
            <TableHead className="w-10 text-right">#</TableHead>
            {columns.map(column => <TableHead key={column} className="font-mono">{column}</TableHead>)}
            <TableHead>Expected</TableHead><TableHead className="text-right">Assertions</TableHead><TableHead>Tags</TableHead><TableHead className="w-32"><span className="sr-only">Actions</span></TableHead>
          </TableRow></TableHeader>
          <TableBody>{shown.map(index => {
            const item = doc.cases[index]!;
            return <Fragment key={index}>
              <TableRow className={cn(editing === index && "bg-muted/40")}>
                <TableCell className="text-right tabular-nums text-muted-foreground-2">{index + 1}</TableCell>
                {columns.map(column => <TableCell key={column} className="max-w-64 whitespace-normal"><span className="line-clamp-2 break-words">{item.vars[column] ?? ""}</span></TableCell>)}
                <TableCell className="max-w-56 whitespace-normal text-muted-foreground-1"><span className="line-clamp-2 break-words">{item.expected ?? item.vars["expected"] ?? ""}</span></TableCell>
                <TableCell className="text-right tabular-nums">{item.assert?.length ?? 0}</TableCell>
                <TableCell><div className="flex flex-wrap gap-1">{(item.tags ?? []).map(tag => <StatusBadge key={tag} appearance="outline">{tag}</StatusBadge>)}</div></TableCell>
                <TableCell className="text-right">
                  <div className="flex justify-end gap-0.5">
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={`Edit case ${index + 1}`} title="Edit" disabled={editing !== null || save.isPending} onClick={() => setEditing(index)}><Pencil aria-hidden="true" /></Button>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={`Duplicate case ${index + 1}`} title="Duplicate" disabled={editing !== null || save.isPending} onClick={() => commit([...doc.cases.slice(0, index + 1), item, ...doc.cases.slice(index + 1)], `duplicated case ${index + 1}`)}><Copy aria-hidden="true" /></Button>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={`Delete case ${index + 1}`} title="Delete" disabled={editing !== null || save.isPending} onClick={() => commit(withCase(doc.cases, index, undefined), `deleted case ${index + 1}: ${caseLabel(item, 40)}`)}><Trash2 aria-hidden="true" /></Button>
                  </div>
                </TableCell>
              </TableRow>
              {editing === index ? <TableRow className="hover:bg-transparent"><TableCell colSpan={columns.length + 5} className="whitespace-normal p-3">
                <CaseEditor initial={caseToForm(item)} saving={save.isPending} onCancel={() => setEditing(null)} onSave={next => commit(withCase(doc.cases, index, next), `edited case ${index + 1}`, () => setEditing(null))} />
              </TableCell></TableRow> : null}
            </Fragment>;
          })}</TableBody>
        </Table>
      </Card>}
    {doc.cases.length && !shown.length ? <EmptyState variant="inline" title="No case matches." /> : null}
  </section>;
}

/** One case's fields: variables, Context, Expected, description, tags and assertions (the setup form's assertion editor). */
function CaseEditor({ initial, saving, onSave, onCancel }: { initial: CaseForm; saving: boolean; onSave: (next: DatasetCase) => void; onCancel: () => void }) {
  const [form, setForm] = useState(initial);
  const options = useBuilderOptions();
  const types = (options.data?.assertionTypes ?? ["contains", "not-contains", "equals", "regex", "llm-rubric", "is-json"]).map(value => ({ value, label: value }));
  const problems = caseProblems(form);
  const patch = (next: Partial<CaseForm>) => setForm(current => ({ ...current, ...next }));
  const reply = form.metadata["failing_reply"];
  return <Card className="gap-4 p-4">
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between"><span className="text-xs font-medium text-muted-foreground-1">Variables</span><AddButton label="Variable" onClick={() => patch({ vars: [...form.vars, { name: "", value: "" }] })} /></div>
      {form.vars.map((row, index) => <div key={index} className="grid items-start gap-2 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_auto]">
        <Input aria-label="Variable name" className="font-mono" value={row.name} placeholder="name" onChange={event => patch({ vars: patchAt(form.vars, index, { name: event.target.value }) })} />
        <Textarea aria-label={`Value of ${row.name || "variable"}`} rows={row.value.length > 80 ? 3 : 1} value={row.value} onChange={event => patch({ vars: patchAt(form.vars, index, { value: event.target.value }) })} />
        <RemoveButton label={`Remove variable ${row.name}`} onClick={() => patch({ vars: removeAt(form.vars, index) })} />
      </div>)}
    </div>
    <div className="grid gap-3 md:grid-cols-2">
      <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground-1">Context <span className="font-normal">(the <span className="font-mono">context</span> variable, for grounded checks)</span>
        <Textarea rows={3} value={form.context} onChange={event => patch({ context: event.target.value })} className="font-normal text-foreground" />
      </label>
      <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground-1">Expected output <span className="font-normal">(<span className="font-mono">{"{{expected}}"}</span> in prompts and assertions)</span>
        <Textarea rows={3} value={form.expected} onChange={event => patch({ expected: event.target.value })} className="font-normal text-foreground" />
      </label>
      <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground-1">Description
        <Input value={form.description} maxLength={500} onChange={event => patch({ description: event.target.value })} className="font-normal text-foreground" />
      </label>
      <label className="flex flex-col gap-1.5 text-xs font-medium text-muted-foreground-1">Tags <span className="font-normal">(comma separated; <span className="font-mono">--filter-tag</span> picks rows)</span>
        <Input value={form.tags} onChange={event => patch({ tags: event.target.value })} className="font-normal text-foreground" />
      </label>
    </div>
    <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between"><span className="text-xs font-medium text-muted-foreground-1">Assertions <span className="font-normal">(added to the config case's own)</span></span><AddButton label="Assertion" onClick={() => patch({ assert: [...form.assert, assertionOf("contains")] })} /></div>
      {form.assert.map((assertion, index) => <AssertionRow key={index} assertion={assertion} types={types.some(t => t.value === assertion.type) ? types : [...types, { value: assertion.type, label: assertion.type }]}
        onChange={next => patch({ assert: form.assert.map((a, i) => (i === index ? next : a)) })} onRemove={() => patch({ assert: removeAt(form.assert, index) })} />)}
    </div>
    {Object.keys(form.metadata).length ? <div className="flex flex-col gap-1.5">
      <span className="text-xs font-medium text-muted-foreground-1">Metadata</span>
      <p className="font-mono text-xs break-words text-muted-foreground-1">{Object.entries(form.metadata).filter(([key]) => key !== "failing_reply").map(([key, value]) => `${key}=${value}`).join("  ")}</p>
      {reply ? <><span className="text-xs text-muted-foreground-1">Failing reply recorded with this case</span><TextBlock className="max-h-40">{reply}</TextBlock></> : null}
    </div> : null}
    {problems.length ? <ul role="alert" className="text-sm text-destructive">{problems.map(problem => <li key={problem}>{problem}</li>)}</ul> : null}
    <div className="flex gap-2">
      <Button type="button" size="sm" disabled={saving || problems.length > 0} onClick={() => onSave(formToCase(form))}>{saving ? "Saving…" : "Save case"}</Button>
      <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={onCancel}>Cancel</Button>
    </div>
  </Card>;
}

function History({ name, config }: { name: string; config: string | undefined }) {
  const query = useDatasetHistory(name, config);
  const history = query.data;
  if (query.error) return <p className="text-sm text-destructive">{errorText(query.error, "Could not read the history.")}</p>;
  if (!history) return null;
  return <section aria-label="Versions" className="flex min-w-0 flex-col gap-3">
    <h2 className="text-sm font-medium">Versions</h2>
    {!history.versions.length ? <p className="text-sm text-muted-foreground-1">No versions recorded yet; the next save from the console starts the history.</p>
      : <Card className="overflow-hidden p-0">
        <Table>
          <TableHeader><TableRow className="hover:bg-transparent"><TableHead>Version</TableHead><TableHead>Saved</TableHead><TableHead>Change</TableHead><TableHead className="text-right">Cases</TableHead></TableRow></TableHeader>
          <TableBody>{history.versions.map((version, index) => <TableRow key={`${version.hash}-${index}`}>
            <TableCell className="font-mono text-xs">{shortHash(version.hash)}{version.hash === history.current && index === 0 ? <span className="ml-2 font-sans text-muted-foreground-1">current</span> : null}</TableCell>
            <TableCell className="text-xs">{displayTime(version.at)}{version.by ? ` by ${version.by}` : ""}</TableCell>
            <TableCell className="max-w-80 whitespace-normal text-xs text-muted-foreground-1">{version.note ?? ""}</TableCell>
            <TableCell className="text-right tabular-nums">{version.cases}</TableCell>
          </TableRow>)}</TableBody>
        </Table>
      </Card>}
    <Compare name={name} config={config} history={history} />
  </section>;
}

/** Version diff: defaults to the previous version against the current file. Hidden until the file has a version other than the current one. */
function Compare({ name, config, history }: { name: string; config: string | undefined; history: DatasetHistory }) {
  const { options, previous } = compareOptions(history);
  const [a, setA] = useState(previous ?? "current");
  const [b, setB] = useState("current");
  const diff = useDatasetDiff(name, a, b, config, Boolean(previous) && a !== b);
  if (!previous) return null;
  return <Card className="gap-3 p-5">
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="font-medium">Compare</span>
      <Select aria-label="Before" className="w-64" value={a} onValueChange={setA} options={options} />
      <span>with</span>
      <Select aria-label="After" className="w-64" value={b} onValueChange={setB} options={options} />
      {a !== b && diff.data?.changed ? <span className="ml-auto text-xs text-muted-foreground-1">{diffSummary(diff.data)}</span> : null}
    </div>
    {a === b ? <p className="text-sm text-muted-foreground-1">Pick two different versions to compare.</p>
      : diff.error ? <p className="text-sm text-destructive">{errorText(diff.error, "Could not compare.")}</p>
      : !diff.data ? <LoadingState label="Comparing" />
      : !diff.data.changed ? <p className="text-sm text-muted-foreground-1">No difference.</p>
      : <pre className="max-h-96 overflow-auto rounded-(--radius-control) border-[0.5px] border-border-1 bg-muted/40 p-3 font-mono text-xs leading-5 whitespace-pre-wrap break-words">
        {diff.data.lines.map((line, index) => <div key={index} className={cn(line.op === "add" && "bg-success/15", line.op === "remove" && "bg-danger/15 line-through decoration-danger/40", line.op === "same" && "text-muted-foreground-2")}>{line.op === "add" ? "+ " : line.op === "remove" ? "- " : "  "}{line.text}</div>)}
      </pre>}
  </Card>;
}
