import { useState, type FormEvent } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { FileWarning, ScanSearch, Trash2 } from "lucide-react";
import { PageHeader } from "@/components/page-shell";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState, ErrorState, LoadingState } from "@/components/state-panel";
import { Disclosure } from "@/ui/components/disclosure";
import { StatusBadge } from "@/ui/components/status-badge";
import { toast } from "@/ui/components/toast";
import { ApiError, errorText } from "@/lib/api-error";
import { useRecordVisit } from "@/components/recent-work";
import { useBreadcrumbLabel } from "@/lib/breadcrumbs";
import { displayTime } from "@/lib/display-time";
import { usePendingGate } from "@/lib/pending-gate";
import { RedteamFrame } from "@/redteam/components";
import {
  findingLabel, formatBytes, scanOutcome, sortFiles, startBody, useDeleteModelScan, useModelScan, useModelScans, useSendModelScanToFindings, useStartModelScan,
  VERDICT_LABEL, VERDICT_TONE, type ModelFile, type ModelScanList, type ModelScanRecord,
} from "@/redteam/model-scans-api";

/** `/redteam/models`: scan a model file or folder of the project with `sbom scan-models`, and the history of scans. */
export function ModelScansPage() {
  const query = useModelScans();
  const loading = usePendingGate(query.isLoading);
  return <RedteamFrame>
    <PageHeader title="Model scans" summary="Reads model files as bytes and lists what would run when they are loaded: pickle imports, Keras Lambda layers, TensorFlow and ONNX operators, chat template injection, and secrets or suspicious links in configs and model cards. Nothing is loaded or executed, and nothing leaves this machine." />
    <div className="flex min-w-0 flex-col gap-6 px-6">
      <ScanForm running={query.data?.running} />
      {query.error ? <ErrorState error={query.error} onRetry={() => void query.refetch()} />
        : loading || !query.data ? <LoadingState label="Loading model scans" />
        : <History data={query.data} />}
    </div>
  </RedteamFrame>;
}

function ScanForm({ running }: { running: ModelScanList["running"] }) {
  const navigate = useNavigate();
  const start = useStartModelScan();
  const [path, setPath] = useState("");
  const [weightStats, setWeightStats] = useState(false);
  const [metadata, setMetadata] = useState(true);
  const [blocklist, setBlocklist] = useState("");
  const busy = start.isPending || Boolean(running);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    start.mutate(startBody(path, weightStats, metadata, blocklist), {
      onSuccess: record => navigate(`/redteam/models/${record.id}`),
      onError: error => toast({ kind: "error", title: "Scan failed", description: errorText(error, "Could not scan the models.") }),
    });
  };
  return <Card className="gap-4 p-5">
    <form className="flex flex-col gap-4" onSubmit={submit} aria-label="Scan models">
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex min-w-64 flex-1 flex-col gap-1.5 text-sm">
          <span className="font-medium">File or folder</span>
          <Input value={path} onChange={event => setPath(event.target.value)} placeholder="models/ or checkpoints/model.pt" autoComplete="off" spellCheck={false} required aria-describedby="model-scan-path-help" />
        </label>
        <Button type="submit" disabled={busy || !path.trim()}><ScanSearch aria-hidden="true" className="size-4" />{start.isPending ? "Scanning…" : "Scan"}</Button>
      </div>
      <p id="model-scan-path-help" className="text-xs text-muted-foreground-2">A path inside the project folder this console was started in. Folders are searched for model files, archives, configs and model cards.</p>
      <div className="flex flex-wrap gap-x-6 gap-y-3">
        <label className="flex items-center gap-2 text-sm"><Switch checked={metadata} onCheckedChange={setMetadata} aria-label="Check configs and model cards" />Check configs and model cards</label>
        <label className="flex items-center gap-2 text-sm"><Switch checked={weightStats} onCheckedChange={setWeightStats} aria-label="Weight statistics" />Weight statistics (low-confidence hints)</label>
      </div>
      <label className="flex flex-col gap-1.5 text-sm">
        <span className="font-medium">Blocklist <span className="font-normal text-muted-foreground-2">(optional, comma-separated)</span></span>
        <Input value={blocklist} onChange={event => setBlocklist(event.target.value)} placeholder="untrusted-org, internal-name" autoComplete="off" spellCheck={false} />
      </label>
      {running && !start.isPending ? <p role="status" className="text-sm text-muted-foreground-1">A scan of <span className="font-mono">{running.path}</span> is running.</p> : null}
    </form>
  </Card>;
}

function History({ data }: { data: ModelScanList }) {
  if (!data.scans.length) return <>
    <EmptyState icon={<ScanSearch />} title="No model scans yet" body="Scan a model file or folder above; each scan is kept here." />
    <Skipped data={data} />
  </>;
  return <section aria-label="Scan history" className="flex min-w-0 flex-col gap-3">
    <h2 className="text-sm font-medium">History</h2>
    <Card className="overflow-hidden p-0">
      <Table className="min-w-[680px]">
        <TableHeader><TableRow className="hover:bg-transparent">
          <TableHead>Scan</TableHead><TableHead>Path</TableHead><TableHead>Result</TableHead>
          <TableHead className="text-right">Files</TableHead><TableHead className="text-right">Findings</TableHead><TableHead>Findings store</TableHead>
        </TableRow></TableHeader>
        <TableBody>{data.scans.map(scan => {
          const outcome = scanOutcome(scan.counts);
          return <TableRow key={scan.id} className="relative">
            <TableCell className="min-w-44"><Link to={`/redteam/models/${scan.id}`} className="font-medium text-foreground outline-none after:absolute after:inset-0 focus-visible:underline">{displayTime(scan.createdAt)}</Link></TableCell>
            <TableCell className="max-w-72 truncate font-mono text-xs" title={scan.path}>{scan.path}</TableCell>
            <TableCell><StatusBadge tone={outcome.tone}>{outcome.label}</StatusBadge></TableCell>
            <TableCell className="text-right tabular-nums">{scan.counts.files}</TableCell>
            <TableCell className="text-right tabular-nums">{scan.counts.findings}</TableCell>
            <TableCell className="text-xs text-muted-foreground-1">{scan.finding ? `Sent ${displayTime(scan.finding.at)}` : "Not sent"}</TableCell>
          </TableRow>;
        })}</TableBody>
      </Table>
    </Card>
    <Skipped data={data} />
  </section>;
}

function Skipped({ data }: { data: ModelScanList }) {
  if (!data.skipped.length) return null;
  return <Disclosure summary={<span className="text-sm">{data.skipped.length} {data.skipped.length === 1 ? "record was" : "records were"} skipped</span>}>
    <ul className="space-y-1 py-2 text-xs text-muted-foreground-1">{data.skipped.map(item => <li key={item.id} className="break-words"><span className="font-mono">{item.id}</span>: {item.reason}</li>)}</ul>
  </Disclosure>;
}

/** `/redteam/models/:id`: one stored scan, its files and findings, with Send to Findings and Delete. */
export function ModelScanPage() {
  const { id = "" } = useParams();
  const query = useModelScan(id);
  const label = query.data ? displayTime(query.data.createdAt) : undefined;
  useBreadcrumbLabel(label);
  useRecordVisit("Model scan", `/redteam/models/${encodeURIComponent(id)}`, label);
  if (query.isLoading) return <RedteamFrame><LoadingState label="Loading scan" variant="detail" /></RedteamFrame>;
  if (query.error || !query.data) {
    const missing = !query.error || (query.error instanceof ApiError && query.error.status === 404);
    return <RedteamFrame><div className="px-6 pt-12">{missing
      ? <EmptyState title="This model scan doesn't exist or may have been removed." action={<Button variant="secondary" size="sm" render={<Link to="/redteam/models" />}>All model scans</Button>} />
      : <ErrorState error={query.error} onRetry={() => void query.refetch()} />}</div></RedteamFrame>;
  }
  return <ScanReport scan={query.data} />;
}

function ScanReport({ scan }: { scan: ModelScanRecord }) {
  const navigate = useNavigate();
  const send = useSendModelScanToFindings(scan.id);
  const remove = useDeleteModelScan();
  const outcome = scanOutcome(scan.counts);
  const reportable = scan.counts.findings > 0 || scan.counts.hints > 0;
  const files = sortFiles(scan.files);
  const sendNow = () => send.mutate(undefined, {
    onSuccess: result => toast({ kind: "success", title: result.alreadyImported ? "Already in Findings" : `Sent ${result.findings} to Findings`, action: { label: "Open", onClick: () => navigate("/findings") } }),
    onError: error => toast({ kind: "error", title: "Not sent", description: errorText(error, "Could not send to Findings.") }),
  });
  const deleteNow = () => remove.mutate(scan.id, {
    onSuccess: () => navigate("/redteam/models"),
    onError: error => toast({ kind: "error", title: "Not deleted", description: errorText(error, "Could not delete the scan.") }),
  });
  const options = [scan.settings.metadata ? "configs and model cards checked" : "configs and model cards skipped", scan.settings.weightStats ? "weight statistics" : "", scan.settings.blocklist.length ? `blocklist: ${scan.settings.blocklist.join(", ")}` : ""].filter(Boolean).join(" · ");
  return <RedteamFrame>
    <PageHeader title={displayTime(scan.createdAt)}
      summary={<span className="break-words"><span className="font-mono text-xs">{scan.path}</span> · {options} · {Math.max(1, Math.round(scan.durationMs / 1000))}s</span>}
      actions={<div className="flex flex-wrap items-start justify-end gap-2">
        <Button variant="outline" size="sm" disabled={send.isPending || !reportable} onClick={sendNow}><FileWarning aria-hidden="true" className="size-4" />{scan.finding ? "Send again" : "Send to Findings"}</Button>
        <Button variant="ghost" size="sm" disabled={remove.isPending} onClick={deleteNow}><Trash2 aria-hidden="true" className="size-4" />Delete</Button>
      </div>} />
    <div className="flex min-w-0 flex-col gap-6 px-6">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <StatusBadge tone={outcome.tone}>{outcome.label}</StatusBadge>
        <span className="text-muted-foreground-1">{scan.counts.files} files: {scan.counts.dangerous} dangerous, {scan.counts.unrecognised} with unrecognised imports, {scan.counts.noneFound} with no dangerous imports found, {scan.counts.notPickle} not pickle, {scan.counts.notScanned} not scanned.</span>
        {scan.finding ? <span className="text-xs text-muted-foreground-2">In Findings {displayTime(scan.finding.at)}</span> : null}
      </div>
      {scan.truncated ? <p role="status" className="text-sm text-muted-foreground-1">The folder was too large to walk completely; some files were not looked at.</p> : null}
      {scan.skippedSymlinks ? <p className="text-sm text-muted-foreground-1">{scan.skippedSymlinks} symbolic {scan.skippedSymlinks === 1 ? "link was" : "links were"} not followed.</p> : null}
      {files.length === 0 ? <EmptyState variant="inline" title="No model files were found at this path." />
        : <section aria-label="Files" className="flex min-w-0 flex-col gap-3">{files.map(file => <FileCard key={file.path} file={file} />)}</section>}
      <p className="text-xs text-muted-foreground-2">“No dangerous imports found” means only that nothing dangerous was found in what was read; it is not a statement that a file is safe.</p>
    </div>
  </RedteamFrame>;
}

function FileCard({ file }: { file: ModelFile }) {
  return <Card className="gap-3 p-4">
    <div className="flex flex-wrap items-center gap-2">
      <span className="min-w-0 flex-1 break-all font-mono text-sm">{file.path}</span>
      <span className="text-xs text-muted-foreground-2">{file.format}{file.protocol !== undefined ? `, protocol ${file.protocol}` : ""} · {formatBytes(file.size)}</span>
      <StatusBadge tone={VERDICT_TONE[file.verdict]}>{VERDICT_LABEL[file.verdict]}</StatusBadge>
      {!file.complete ? <StatusBadge tone="warning" appearance="outline">Partly read</StatusBadge> : null}
    </div>
    <p className="text-sm text-muted-foreground-1 break-words">{file.summary}</p>
    {file.findings.length ? <ul className="space-y-1.5" aria-label="Findings">{file.findings.map((item, index) => <li key={`${item.member ?? ""}-${item.qualified}-${index}`} className="text-sm break-words">
      <StatusBadge tone={item.risk === "dangerous" ? "danger" : "warning"} appearance="outline">{findingLabel(item)}</StatusBadge>{" "}
      <span className="font-mono text-xs">{item.qualified}</span>{item.called ? <span className="text-xs text-muted-foreground-2"> (called)</span> : null}
      {item.member ? <span className="text-xs text-muted-foreground-2"> in <span className="font-mono">{item.member}</span></span> : null}
      {item.cves?.length ? <span className="text-xs text-muted-foreground-2"> [{item.cves.join(", ")}]</span> : null}
      <span className="text-muted-foreground-1"> - {item.reason}</span>
    </li>)}</ul> : null}
    {file.hints?.length ? <ul className="space-y-1 text-xs text-muted-foreground-1" aria-label="Hints">{file.hints.map((hint, index) => <li key={index} className="break-words">Hint: {hint.member ? `${hint.member}: ` : ""}{hint.message}</li>)}</ul> : null}
    {file.warnings.length ? <ul className="space-y-1 text-xs text-muted-foreground-2" aria-label="Warnings">{file.warnings.map((warning, index) => <li key={index} className="break-words">Warning: {warning}</li>)}</ul> : null}
  </Card>;
}
