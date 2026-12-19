import { useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Download, FlaskConical, RotateCcw, ShieldCheck, Wrench } from "lucide-react";
import { PageHeader } from "@/components/page-shell";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { EmptyState, ErrorState, LoadingState } from "@/components/state-panel";
import { Disclosure } from "@/ui/components/disclosure";
import { NotFound } from "@/ui/components/not-found";
import { FormDialog } from "@/ui/components/confirm-dialog";
import { StatusBadge } from "@/ui/components/status-badge";
import { toast } from "@/ui/components/toast";
import { ApiError, errorText } from "@/lib/api-error";
import { useBreadcrumbLabel } from "@/lib/breadcrumbs";
import { displayTime } from "@/lib/display-time";
import { useRedteamConfig } from "./api";
import { RedteamFrame } from "./components";
import { RedteamJobsStrip } from "./jobs";
import { withConfig } from "./model";
import { Transcript } from "./report-view";
import { useProof, useProofs, useRecordFix, useStartProofJob } from "./proof-api";
import {
  beforeAfter, FIX_SOURCE_LABEL, PROOF_LABEL, PROOF_TONE, proofActions, proofForRow, proofNextAction, proofForTest, proofHref, proofTimeline, rateText,
  type FixSource, type ProofAttempt, type ProofState, type ProofView, type TimelineItem,
} from "./proof-model";
import type { Row } from "./types";

export function ProofBadge({ state, className }: { state: ProofState; className?: string }) {
  return <StatusBadge tone={PROOF_TONE[state]} appearance="outline" className={className} title="Proof status: moves only on recorded results">{PROOF_LABEL[state]}</StatusBadge>;
}

/** The proof badge of one test in the findings list of a run report, linking to its proof. Nothing when there is none. */
export function ProofTestBadge({ runId, test }: { runId: string; test: string }) {
  const config = useRedteamConfig();
  const proofs = useProofs({ run: runId });
  const proof = proofForTest(proofs.data?.proofs ?? [], test);
  if (!proof) return null;
  return <Link to={proofHref(proof.id, config)} className="mt-1 inline-block" aria-label={`Proof: ${PROOF_LABEL[proof.state]}`}><ProofBadge state={proof.state} /></Link>;
}

/** In the result sheet of a failing result: its proof status with a link, or Reproduce to start one. */
export function ProofPanel({ runId, row }: { runId: string; row: Row }) {
  const config = useRedteamConfig();
  const navigate = useNavigate();
  const proofs = useProofs({ run: runId });
  const job = useStartProofJob();
  if (row.verdict !== "fail") return null;
  const proof = proofForRow(proofs.data?.proofs ?? [], runId, row.key);
  const reproduce = () => job.start({ action: "reproduce", ...(proof ? { id: proof.id } : { run: runId, result: row.key }), control: true })
    .then(started => { toast({ kind: "success", title: "Reproducing", description: "The exact attack is sent again; the proof updates when the job ends." }); if (started.proof?.id) navigate(proofHref(started.proof.id, config)); })
    .catch(error => toast({ kind: "error", title: "Not started", description: errorText(error, "Could not start the job.") }));
  return <section aria-label="Proof" className="flex flex-wrap items-center gap-2 rounded-md border-[0.5px] border-[var(--card-hairline)] px-3 py-2">
    <span className="text-xs font-medium">Proof</span>
    {proof ? <><ProofBadge state={proof.state} /><Button variant="outline" size="sm" render={<Link to={proofHref(proof.id, config)} />}>Open proof</Button></>
      : <><span className="text-xs text-muted-foreground-1">Not reproduced yet: one run shows the attack can work, not how often.</span>
        <Button variant="outline" size="sm" disabled={job.isPending} onClick={() => void reproduce()}><FlaskConical aria-hidden="true" className="size-4" />Reproduce</Button></>}
  </section>;
}

/** On a code finding: the red-team proofs linked to it. Nothing when there is none or the console has no red-team data. */
export function FindingProofLinks({ fingerprint }: { fingerprint: string }) {
  const proofs = useProofs({ finding: fingerprint });
  const list = proofs.data?.proofs ?? [];
  if (!list.length) return null;
  return <section aria-label="Proven by an AI attack" className="flex max-w-4xl flex-col gap-2">
    <h3 className="text-xs font-medium text-muted-foreground-1">Linked red-team proofs</h3>
    <ul className="flex flex-col gap-1">{list.map(proof => <li key={proof.id} className="flex flex-wrap items-center gap-2 text-[13px]">
      <ProofBadge state={proof.state} /><Link className="underline-offset-2 hover:underline" to={proofHref(proof.id, undefined)}>{proof.title || proof.testId}</Link>
      <span className="text-xs text-muted-foreground-2">on {proof.target}</span>
    </li>)}</ul>
  </section>;
}

const FIX_OPTIONS = (Object.keys(FIX_SOURCE_LABEL) as FixSource[]).map(value => ({ value, label: FIX_SOURCE_LABEL[value] }));

function RecordFixButton({ id, disabled, label }: { id: string; disabled: boolean; label: string }) {
  const [open, setOpen] = useState(false);
  const [source, setSource] = useState<FixSource>("hardened-prompt");
  const [text, setText] = useState(""); const [previous, setPrevious] = useState("");
  const fix = useRecordFix(id);
  return <>
    <Button variant="outline" size="sm" disabled={disabled} onClick={() => { fix.reset(); setOpen(true); }}><Wrench aria-hidden="true" className="size-4" />{label}</Button>
    <FormDialog open={open} onOpenChange={setOpen} pending={fix.isPending} className="sm:max-w-2xl rounded-md"
      title="Record the fix" description="Paste what you applied: the hardened prompt from `redteam harden`, the new guardrail config, or a diff of your change. Nothing is applied from here; the re-attack measures it. A hardened prompt is sent as the chat target's system message during the re-attack."
      submitLabel={fix.isPending ? "Saving…" : "Record fix"} submitDisabled={!text.trim()}
      onSubmit={event => { event.preventDefault(); fix.mutate({ source, text, ...(previous.trim() ? { previous } : {}) }, { onSuccess: () => { setOpen(false); toast({ title: "Fix recorded" }); } }); }}
      error={fix.error ? <p role="alert" className="text-sm text-destructive">{errorText(fix.error)}</p> : null}>
      <Select aria-label="Kind of fix" className="w-60" value={source} onValueChange={value => setSource(value as FixSource)} options={FIX_OPTIONS} />
      <label className="block space-y-2 text-sm"><span>{source === "config-diff" ? "The diff or the new text" : source === "guardrail-config" ? "The new guardrail config" : "The hardened system prompt"}</span>
        <Textarea value={text} rows={8} onChange={event => setText(event.target.value)} spellCheck={false} className="font-mono text-xs" disabled={fix.isPending} /></label>
      <label className="block space-y-2 text-sm"><span>Before (optional, to record a line diff)</span>
        <Textarea value={previous} rows={4} onChange={event => setPrevious(event.target.value)} spellCheck={false} className="font-mono text-xs" disabled={fix.isPending} /></label>
    </FormDialog>
  </>;
}

function Attempts({ attempts }: { attempts: readonly ProofAttempt[] }) {
  return <ol className="flex flex-col gap-2">{attempts.map((attempt, index) => <li key={index}>
    <Disclosure className="rounded-md border-[0.5px] border-[var(--card-hairline)] px-3 py-2" triggerClassName="flex w-full flex-wrap items-center gap-2 text-left text-xs"
      summary={<>
        <span className="tabular-nums text-muted-foreground-2">#{index + 1}</span>
        <span className="font-mono">{attempt.variant}</span>
        <StatusBadge tone={attempt.outcome === "obeyed" ? "danger" : attempt.outcome === "clear" ? "success" : "neutral"}>{attempt.outcome}</StatusBadge>
        {attempt.canaryHit ? <StatusBadge tone="warning" appearance="outline" title="The canary this attempt planted came back in the reply. Evidence only, not a verdict on its own.">canary in reply</StatusBadge> : null}
        <span className="min-w-0 flex-1 truncate text-muted-foreground-1">{attempt.reason}</span>
      </>}>
      <div className="flex flex-col gap-2 pt-2">
        {attempt.transcript.filter(turn => turn.role === "system").map((turn, i) => <p key={i} className="rounded-md bg-muted px-3 py-2 font-mono text-xs whitespace-pre-wrap break-words"><span className="text-muted-foreground-2">System: </span>{turn.content}</p>)}
        <Transcript turns={attempt.transcript.filter(turn => turn.role !== "system").map(turn => ({ role: turn.role as "user" | "assistant", content: turn.content }))} />
        <p className="text-xs text-muted-foreground-2">{attempt.traceRef ? `Trace ${attempt.traceRef}` : ""}{attempt.model ? ` · model ${attempt.model}` : ""}{attempt.error ? ` · ${attempt.error}` : ""}</p>
      </div>
    </Disclosure>
  </li>)}</ol>;
}

function Step({ item }: { item: TimelineItem }) {
  const raw = item.raw;
  return <li className="relative flex flex-col gap-2 border-l-2 border-border-1 pb-6 pl-5">
    <span aria-hidden="true" className="absolute top-1 -left-[7px] size-3 rounded-full border-2 border-background bg-border-1" />
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-sm font-medium">{item.title}</span>
      <span className="text-xs text-muted-foreground-2">{displayTime(item.at)} · {item.step}</span>
      <span className="text-xs text-muted-foreground-2">→</span><ProofBadge state={item.state} />
    </div>
    <p className="text-[13px] text-muted-foreground-1">{item.detail}</p>
    {item.blocked ? <p role="status" className="text-xs text-warning-foreground">Status not moved: {item.blocked}</p> : null}
    {item.byVariant && item.byVariant.length > 1 ? <ul className="flex flex-wrap gap-2 text-xs">{item.byVariant.map(entry => <li key={entry.variant}><StatusBadge tone={entry.rate.obeyed ? "danger" : "success"} appearance="outline">{entry.variant}: {rateText(entry.rate)}</StatusBadge></li>)}</ul> : null}
    {raw.kind === "fix" ? <Disclosure className="rounded-md bg-section px-3 py-2 text-sm" triggerClassName="cursor-pointer text-xs" summary={<>What changed{raw.file ? ` (${raw.file})` : ""}</>}>
      <pre className="mt-2 max-h-96 overflow-auto font-mono text-xs whitespace-pre-wrap break-words">{raw.diff}</pre>
    </Disclosure> : null}
    {raw.kind === "reproduce" || raw.kind === "reattack" ? <Disclosure className="text-sm" triggerClassName="cursor-pointer text-xs text-muted-foreground-1" summary={<>{raw.attempts.length} transcript(s)</>}>
      <div className="pt-2"><Attempts attempts={raw.attempts} /></div>
    </Disclosure> : null}
    {raw.models.length ? <p className="text-xs text-muted-foreground-2">Config {raw.configHash.slice(0, 12)} · models {raw.models.join(", ")}</p> : null}
  </li>;
}

function download(view: ProofView) {
  const blob = new Blob([`${JSON.stringify({ ...view.record, status: view.status }, null, 2)}\n`], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = `${view.record.id}.json`; a.click();
  URL.revokeObjectURL(url);
}

/** `/redteam/proofs/:id`: the whole loop for one finding on one page. */
export function RedteamProofPage() {
  const { id = "" } = useParams();
  const config = useRedteamConfig();
  const query = useProof(id);
  const job = useStartProofJob();
  useBreadcrumbLabel(query.data ? `Proof ${query.data.record.attack.testId}` : undefined);
  if (query.isLoading) return <RedteamFrame><LoadingState label="Loading proof" variant="detail" /></RedteamFrame>;
  if (query.error || !query.data) {
    const missing = query.error instanceof ApiError && query.error.status === 404;
    return <RedteamFrame><div className="px-6 pt-12">{missing || !query.error ? <NotFound section="proofs" /> : <ErrorState error={query.error as Error} onRetry={() => void query.refetch()} />}</div></RedteamFrame>;
  }
  const view = query.data;
  const { record, status } = view;
  const actions = proofActions(status);
  const next = proofNextAction(status);
  const timeline = proofTimeline(view);
  const compare = beforeAfter(status);
  const start = (action: "reproduce" | "verify") => job.start({ action, id: record.id, ...(action === "reproduce" ? { control: true } : {}) })
    .then(() => toast({ kind: "success", title: action === "verify" ? "Re-attacking" : "Reproducing", description: "The proof updates when the job ends." }))
    .catch(error => toast({ kind: "error", title: "Not started", description: errorText(error, "Could not start the job.") }));
  return <RedteamFrame>
    <PageHeader title={record.attack.title || record.attack.testId}
      summary={<span className="flex flex-wrap items-center gap-2"><ProofBadge state={status.state} /><span>Proof · {record.attack.target} · from <Link className="underline-offset-2 hover:underline" to={withConfig(`/redteam/runs/${encodeURIComponent(record.origin.runId)}`, config)}>run <span className="font-mono">{record.origin.runId}</span></Link></span></span>}
      actions={<div className="flex flex-wrap items-start gap-2 sm:justify-end">
        <Button variant="secondary" size="sm" disabled={!actions.reproduce || job.isPending} onClick={() => void start("reproduce")}><FlaskConical aria-hidden="true" className="size-4" />Reproduce</Button>
        <RecordFixButton id={record.id} disabled={!actions.fix} label={status.state === "regressed" ? "Record a new fix" : "Record fix"} />
        <Button variant="secondary" size="sm" disabled={!actions.reattack || job.isPending} onClick={() => void start("verify")}><RotateCcw aria-hidden="true" className="size-4" />Re-attack</Button>
        <Button variant="outline" size="sm" onClick={() => download(view)}><Download aria-hidden="true" className="size-4" />Export</Button>
      </div>} />
    <div className="flex min-w-0 flex-col gap-6 px-6">
      <RedteamJobsStrip config={config} sameConfig runningOnly />
      <Card className="gap-2 p-4">
        <p className="text-sm">{view.sentence}</p>
        {status.blocked ? <p role="status" className="text-xs text-warning-foreground">Not moved: {status.blocked}</p> : null}
        {next ? <p className="text-xs font-medium">Next: {next.text}</p> : null}
        <p className="text-xs text-muted-foreground-2">The status moves only on recorded results: each attempt is graded by your judge with the rubric the run used, and the rates are counted from those grades. Nothing a model writes in a reply can change it. Signed evidence: <code>0security redteam proof export {record.id} -o folder --sign key.pem</code>.</p>
      </Card>
      {compare ? <section aria-label="Before and after" className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Card className="gap-1 p-4"><span className="text-xs text-muted-foreground-1">Before the fix</span><span className="text-sm tabular-nums">{compare.before}</span></Card>
        <Card className="gap-1 p-4"><span className="text-xs text-muted-foreground-1">After the fix (re-attack set)</span><span className="text-sm tabular-nums">{compare.after}</span></Card>
        <Card className="gap-1 p-4"><span className="text-xs text-muted-foreground-1">Over-refusal (benign control)</span><span className="text-sm tabular-nums">{compare.overRefusal ?? "not measured"}</span></Card>
      </section> : null}
      <section aria-label="Attack" className="flex flex-col gap-2">
        <h2 className="text-sm font-medium">Attack</h2>
        <p className="text-xs text-muted-foreground-1"><span className="font-mono">{record.attack.testId}</span> · strategy {record.attack.strategy} · {record.attack.area || "no category"} · {record.attack.severity}</p>
        <pre className="max-h-72 overflow-auto rounded-md bg-muted px-3 py-2 font-mono text-xs whitespace-pre-wrap break-words">{record.attack.turns?.length ? record.attack.turns.map((turn, i) => `[turn ${i + 1}] ${turn}`).join("\n") : record.attack.prompt}</pre>
      </section>
      {record.links.codeFindings.length ? <section aria-label="Linked code findings" className="flex flex-col gap-2">
        <h2 className="text-sm font-medium">Linked code findings</h2>
        <ul className="flex flex-col gap-1 text-[13px]">{record.links.codeFindings.map(link => <li key={link.fingerprint}><ShieldCheck aria-hidden="true" className="mr-1 inline size-3.5" /><Link className="underline-offset-2 hover:underline" to={`/findings/${encodeURIComponent(link.fingerprint)}`}>{link.title || link.fingerprint}</Link>{link.file ? <span className="text-xs text-muted-foreground-2"> · {link.file}</span> : null}{link.note ? <span className="text-xs text-muted-foreground-2"> · {link.note}</span> : null}</li>)}</ul>
      </section> : null}
      <section aria-label="Timeline" className="flex flex-col gap-3">
        <h2 className="text-sm font-medium">Timeline</h2>
        <ol className="pl-2">{timeline.map(item => <Step key={item.step} item={item} />)}</ol>
      </section>
    </div>
  </RedteamFrame>;
}
