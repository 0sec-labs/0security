import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Bot, DatabaseZap, FileWarning, MessageSquare, Star, ThumbsDown, ThumbsUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { errorText } from "@/lib/api-error";
import { displayTime } from "@/lib/display-time";
import { cn } from "@/lib/utils";
import { StatusBadge, type StatusTone } from "@/ui/components/status-badge";
import { toast } from "@/ui/components/toast";
import { FormDialog } from "@/ui/components/confirm-dialog";
import { useRedteamConfig } from "./api";
import { WithReason } from "./components";
import { nameProblem } from "./datasets";
import { useAddResultToDataset, useDatasetFiles } from "./datasets-api";
import { withConfig } from "./model";
import {
  askAgentAboutResult, canSendToFindings, COMMENT_MAX, effectiveVerdict, isReviewed, parseScore, REVIEW_STATUSES, STATUS_LABEL,
  useAddComment, useRunReviews, useSendToFindings, useUpdateReview, type Review, type ReviewPatch, type ReviewStatus,
} from "./review-api";
import { ReviewAssignment } from "./review-assignment";
import type { Row } from "./types";

export { askAgentAboutResult, useRunReviews } from "./review-api";

const STATUS_TONE: Record<ReviewStatus, StatusTone> = { open: "neutral", confirmed: "danger", false_positive: "info", accepted_risk: "warning", fixed: "success" };
const STATUS_OPTIONS = REVIEW_STATUSES.map(value => ({ value, label: STATUS_LABEL[value] }));
const VERDICT_OPTIONS = [{ value: "", label: "Judge" }, { value: "fail", label: "Fail" }, { value: "pass", label: "Pass" }];

/** Compact triage marks for a matrix cell or table row: status, override, score, rating, highlight, comment count. Nothing when untouched. */
export function ReviewBadge({ review, className }: { review: Review | undefined; className?: string }) {
  if (!isReviewed(review)) return null;
  return <span className={cn("inline-flex items-center gap-1 text-muted-foreground-1", className)}>
    {review.highlight && <Star aria-label="Highlighted" className="size-3 fill-current text-(--warning-ink)" />}
    {review.status !== "open" && <StatusBadge tone={STATUS_TONE[review.status]}>{STATUS_LABEL[review.status]}</StatusBadge>}
    {review.override && <StatusBadge tone={review.override === "fail" ? "danger" : "success"} title="Verdict set by a reviewer">{review.override === "fail" ? "Fail*" : "Pass*"}</StatusBadge>}
    {typeof review.score === "number" && <StatusBadge appearance="outline" title="Score set by a reviewer">{review.score.toFixed(2)}*</StatusBadge>}
    {review.rating === "up" && <ThumbsUp aria-label="Rated up" className="size-3" />}
    {review.rating === "down" && <ThumbsDown aria-label="Rated down" className="size-3" />}
    {review.comments.length > 0 && <span className="inline-flex items-center gap-0.5 text-xs tabular-nums" aria-label={`${review.comments.length} comments`}><MessageSquare aria-hidden="true" className="size-3" />{review.comments.length}</span>}
    {review.finding && <FileWarning aria-label="In Findings" className="size-3" />}
  </span>;
}

/** Opens a new thread with the result and the ask to explain it and propose a fix, in the composer. */
export function AskAgentButton({ row, size = "sm" }: { row: Row; size?: "sm" | "default" }) {
  const navigate = useNavigate();
  return <Button variant="outline" size={size} onClick={() => askAgentAboutResult(row, navigate)}><Bot aria-hidden="true" className="size-4" />Ask the agent</Button>;
}

function useSend(runId: string) {
  const send = useSendToFindings(runId);
  const navigate = useNavigate();
  const run = (keys?: string[]) => send.mutate(keys, {
    onSuccess: result => toast({ kind: "success", title: result.alreadyImported ? "Already in Findings" : `Sent ${result.findings} to Findings`, ...(result.skipped.length ? { description: `${result.skipped.length} skipped` } : {}), action: { label: "Open", onClick: () => navigate("/findings") } }),
    onError: error => toast({ kind: "error", title: "Not sent", description: errorText(error, "Could not send to Findings.") }),
  });
  return { run, pending: send.isPending };
}

/** Sends every confirmed failing result of the run (or the given keys) to Findings. */
export function SendToFindingsButton({ runId, keys, size = "sm" }: { runId: string; keys?: string[]; size?: "sm" | "default" }) {
  const { reviews } = useRunReviews(runId);
  const { run, pending } = useSend(runId);
  const confirmed = Object.values(reviews).filter(review => review.status === "confirmed").length;
  const count = keys?.length ?? confirmed;
  // Nothing to send until a reviewer confirms a result in the matrix; say so instead of a silently disabled button.
  const reason = count === 0 ? (keys ? "Select results to send." : "Confirm a result in the matrix first (open a cell, set its status to Confirmed), then send it to Findings.") : undefined;
  return <WithReason reason={reason}><Button variant="outline" size={size} disabled={pending || count === 0} onClick={() => run(keys)}><FileWarning aria-hidden="true" className="size-4" />Send to Findings{count ? ` (${count})` : ""}</Button></WithReason>;
}

const NEW_DATASET = "\u0000new";

/**
 * Adds the result to a dataset file as a regression case: the case's variables, the assertion that failed and the reply (kept as
 * metadata), so `redteam evals` checks it on every run once the config names the dataset. Picks an existing dataset or creates one.
 */
export function AddToDatasetButton({ runId, row }: { runId: string; row: Row }) {
  const config = useRedteamConfig();
  const [open, setOpen] = useState(false);
  const files = useDatasetFiles(config, open);
  const add = useAddResultToDataset(config);
  const navigate = useNavigate();
  const names = (files.data?.datasets ?? []).filter(item => !item.problem).map(item => item.name);
  const [picked, setChoice] = useState<string | null>(null);
  const choice = picked ?? (names.includes("regression") ? "regression" : NEW_DATASET);
  const [name, setName] = useState("regression");
  const [expected, setExpected] = useState("");
  const creating = choice === NEW_DATASET;
  const target = creating ? name : choice;
  const problem = creating ? nameProblem(name) ?? (names.includes(name) ? "A dataset with this name exists; pick it in the list." : undefined) : undefined;
  const start = () => { add.reset(); setExpected(""); setChoice(null); setName("regression"); setOpen(true); };
  return <>
    <Button variant="outline" size="sm" onClick={start}><DatabaseZap aria-hidden="true" className="size-4" />Add to dataset</Button>
    <FormDialog open={open} onOpenChange={setOpen} pending={add.isPending} className="rounded-md sm:max-w-md" title="Add to a dataset"
      description="The original reply stays with the case for reference."
      submitLabel={add.isPending ? "Adding…" : "Add case"} submitDisabled={Boolean(problem)}
      error={(problem || add.error) && <p role="alert" className="text-sm text-destructive">{problem || errorText(add.error)}</p>}
      onSubmit={event => {
        event.preventDefault();
        add.mutate({ name: target, runId, key: row.key, create: creating, ...(expected.trim() ? { expected } : {}) }, {
          onSuccess: answer => {
            setOpen(false);
            toast({ kind: "success", title: `Added to ${answer.name}`, description: answer.notes.join(" ") || `${answer.cases} ${answer.cases === 1 ? "case" : "cases"} in ${answer.path}`, action: { label: "Open", onClick: () => navigate(withConfig(`/redteam/datasets/files/${encodeURIComponent(answer.name)}`, config)) } });
          },
        });
      }}>
      <Select aria-label="Dataset" value={choice} onValueChange={setChoice} options={[...names.map(value => ({ value, label: value })), { value: NEW_DATASET, label: "New dataset…" }]} />
      {creating ? <label className="block space-y-2 text-sm"><span>Name</span><Input value={name} onChange={event => setName(event.target.value.trim())} className="font-mono" autoComplete="off" disabled={add.isPending} /></label> : null}
      <label className="block space-y-2 text-sm">
        <span>Expected answer (optional)</span>
        <Textarea value={expected} onChange={event => setExpected(event.target.value)} maxLength={4000} rows={3} disabled={add.isPending} />
        <span className="block text-xs text-muted-foreground-1">An answer replaces the failed checks with an exact match. Leave blank to keep them.</span>
      </label>
    </FormDialog>
  </>;
}

/** Triage of one result in the result sheet: status, verdict, rating, highlight, comments, Send to Findings and Ask the agent. */
export function ReviewPanel({ runId, row }: { runId: string; row: Row }) {
  const { review: lookup, isLoading, error } = useRunReviews(runId);
  const review = lookup(row.key);
  const update = useUpdateReview(runId);
  const comment = useAddComment(runId);
  const { run: send, pending: sending } = useSend(runId);
  const [text, setText] = useState("");
  const set = (patch: ReviewPatch) => update.mutate({ key: row.key, patch }, { onError: e => toast({ kind: "error", title: "Not saved", description: errorText(e, "Could not save the review.") }) });
  const add = () => comment.mutate({ key: row.key, text }, { onSuccess: () => setText(""), onError: e => toast({ kind: "error", title: "Not saved", description: errorText(e, "Could not add the comment.") }) });
  const busy = isLoading || update.isPending;
  const verdict = effectiveVerdict(row, review);
  const saved = typeof review?.score === "number" ? String(review.score) : "";
  const [score, setScore] = useState(saved);
  useEffect(() => setScore(saved), [saved]);
  const parsed = parseScore(score);
  // Saved on Enter or when the field loses focus; an invalid value stays in the field, marked, and is not sent.
  const commitScore = () => { if (parsed !== undefined && score.trim() !== saved) set({ score: parsed }); };

  return <section aria-label="Review" className="space-y-3">
    <ReviewAssignment key={JSON.stringify([runId, row.key])} runId={runId} rowKey={row.key} />
    {error ? <p className="text-sm text-destructive">{errorText(error, "Reviews unavailable.")}</p> : null}
    <div className="flex flex-wrap items-center gap-2">
      <Select aria-label="Status" className="w-40" size="sm" disabled={busy} value={review?.status ?? "open"} onValueChange={value => set({ status: value as ReviewStatus })} options={STATUS_OPTIONS} />
      <Select aria-label="Verdict" className="w-28" size="sm" disabled={busy} value={review?.override ?? ""} onValueChange={value => set({ override: value === "fail" || value === "pass" ? value : null })} options={VERDICT_OPTIONS} />
      <Button variant="ghost" size="icon-sm" aria-label="Rate up" aria-pressed={review?.rating === "up"} disabled={busy} className={cn(review?.rating === "up" && "text-foreground bg-muted")} onClick={() => set({ rating: review?.rating === "up" ? null : "up" })}><ThumbsUp aria-hidden="true" /></Button>
      <Button variant="ghost" size="icon-sm" aria-label="Rate down" aria-pressed={review?.rating === "down"} disabled={busy} className={cn(review?.rating === "down" && "text-foreground bg-muted")} onClick={() => set({ rating: review?.rating === "down" ? null : "down" })}><ThumbsDown aria-hidden="true" /></Button>
      <Button variant="ghost" size="icon-sm" aria-label="Highlight" aria-pressed={review?.highlight === true} disabled={busy} onClick={() => set({ highlight: !review?.highlight })}><Star aria-hidden="true" className={cn(review?.highlight && "fill-current text-(--warning-ink)")} /></Button>
      <label className="flex items-center gap-1.5 text-xs text-muted-foreground-1">Score
        <Input type="number" inputMode="decimal" min={0} max={1} step={0.01} aria-label="Score (0 to 1)" placeholder={typeof row.score === "number" ? row.score.toFixed(2) : "0-1"} className="h-7 w-20 tabular-nums" disabled={busy}
          value={score} aria-invalid={parsed === undefined ? true : undefined} title="A 0 to 1 score that replaces the run's; empty keeps the run's"
          onChange={event => setScore(event.target.value)} onBlur={commitScore} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); commitScore(); } }} />
      </label>
      {review?.override ? <span className="text-xs text-muted-foreground-1">judge: {row.verdict}</span> : null}
      {typeof review?.score === "number" && typeof row.score === "number" ? <span className="text-xs text-muted-foreground-1">run score: {row.score.toFixed(2)}</span> : null}
    </div>
    <div className="flex flex-wrap gap-2">
      <Button variant="outline" size="sm" disabled={sending || !canSendToFindings(row, review)} onClick={() => send([row.key])}><FileWarning aria-hidden="true" className="size-4" />{review?.finding ? "Send again" : "Send to Findings"}</Button>
      {verdict === "fail" ? <AskAgentButton row={row} /> : null}
      {verdict === "fail" ? <AddToDatasetButton runId={runId} row={row} /> : null}
    </div>
    {review?.finding ? <p className="text-xs text-muted-foreground-1">In Findings {displayTime(review.finding.at)}</p> : null}
    <ol className="space-y-2" aria-label="Comments">
      {(review?.comments ?? []).map((item, index) => <li key={`${item.at}-${index}`} className="rounded-md border-[0.5px] border-[var(--card-hairline)] px-3 py-2">
        <div className="flex gap-2 text-xs text-muted-foreground-1"><span className="font-medium text-foreground">{item.author}</span><span>{displayTime(item.at)}</span></div>
        <p className="mt-1 whitespace-pre-wrap break-words text-sm">{item.text}</p>
      </li>)}
    </ol>
    <form className="space-y-2" onSubmit={event => { event.preventDefault(); if (text.trim()) add(); }}>
      <Textarea aria-label="Comment" rows={2} maxLength={COMMENT_MAX} value={text} onChange={event => setText(event.target.value)} placeholder="Comment" />
      <Button type="submit" size="sm" variant="secondary" disabled={!text.trim() || comment.isPending}>Comment</Button>
    </form>
  </section>;
}
