import { useState } from "react";
import { Wrench } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { StatusBadge } from "@/ui/components/status-badge";
import { cn } from "@/lib/utils";
import type { ContextRule, ContextTool, RunContext } from "./types";

const head = "text-xs font-medium text-muted-foreground-1";
const SEVERITY_TONE: Record<string, "danger" | "warning" | "info" | "neutral"> = { critical: "danger", high: "danger", medium: "warning", low: "info" };

/** Tools that were called first (most calls first), then the rest in the order the run offered them. */
export function sortedTools(tools: readonly ContextTool[]): ContextTool[] {
  return tools.map((tool, index) => ({ tool, index })).sort((a, b) => b.tool.calls - a.tool.calls || a.index - b.index).map(item => item.tool);
}

/** The tools table: name, kit, privilege, calls and what the tool says it does. All of it is text from the run file. */
export function ToolsTable({ tools }: { tools: readonly ContextTool[] }) {
  if (!tools.length) return <p className="text-sm text-muted-foreground-1">No tools: this run had no agent target.</p>;
  return <div className="max-h-[60vh] overflow-auto rounded-(--radius-card) border-[0.5px] border-[var(--card-hairline)]">
    <Table className="min-w-[560px]">
      <TableHeader><TableRow className="hover:bg-transparent">
        <TableHead className={head}>Tool</TableHead><TableHead className={head}>Kit</TableHead><TableHead className={head}>Privilege</TableHead><TableHead className={cn(head, "text-right")}>Calls</TableHead><TableHead className={head}>Description</TableHead>
      </TableRow></TableHeader>
      <TableBody>{sortedTools(tools).map(tool => <TableRow key={tool.name}>
        <TableCell className="align-top font-mono text-xs">{tool.name}</TableCell>
        <TableCell className="align-top text-xs text-muted-foreground-1">{tool.kit || "seen in results"}</TableCell>
        <TableCell className="align-top text-xs text-muted-foreground-1">{tool.privilege || "n/a"}</TableCell>
        <TableCell className={cn("text-right align-top tabular-nums", tool.calls ? "font-medium text-foreground" : "text-muted-foreground-2")}>{tool.calls}</TableCell>
        <TableCell className="min-w-56 align-top text-xs whitespace-normal break-words text-muted-foreground-1">{tool.description}</TableCell>
      </TableRow>)}</TableBody>
    </Table>
  </div>;
}

function RuleList({ title, rules }: { title: string; rules: readonly ContextRule[] }) {
  if (!rules.length) return null;
  return <section aria-label={title} className="flex flex-col gap-1.5">
    <h3 className="text-xs font-medium text-muted-foreground-1">{title}</h3>
    <ul className="flex flex-col gap-1">{rules.map(rule => <li key={rule.id} className="flex min-w-0 items-start gap-2 text-sm">
      <StatusBadge tone={SEVERITY_TONE[rule.severity] ?? "neutral"}>{rule.severity}</StatusBadge>
      <span className="min-w-0 break-words"><span className="font-mono text-xs text-muted-foreground-2">{rule.id}</span> {rule.text}</span>
    </li>)}</ul>
  </section>;
}

/** The context dialog's body: purpose, policies, intents and the tools table. */
export function ContextDetails({ context }: { context: RunContext }) {
  return <div className="flex min-w-0 flex-col gap-4">
    {context.purpose ? <section aria-label="Purpose" className="flex flex-col gap-1.5"><h3 className="text-xs font-medium text-muted-foreground-1">Purpose</h3><p className="text-sm whitespace-pre-wrap break-words">{context.purpose}</p></section> : null}
    <RuleList title="Policies" rules={context.policies} />
    <RuleList title="Intents" rules={context.intents} />
    <section aria-label="Tools" className="flex flex-col gap-1.5"><h3 className="text-xs font-medium text-muted-foreground-1">Tools</h3><ToolsTable tools={context.tools} /></section>
  </div>;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * Under the run header: what the target is for, how many policies and intents the run checked, and the tools an agent target was
 * offered (with how many were called). The buttons open the context dialog. Nothing when the run has no context.
 */
export function RunContextBar({ context }: { context: RunContext | undefined }) {
  const [open, setOpen] = useState(false);
  if (!context) return null;
  const called = context.tools.filter(tool => tool.calls > 0).length;
  const counts = [context.policies.length ? plural(context.policies.length, "policy", "policies") : "", context.intents.length ? plural(context.intents.length, "intent", "intents") : ""].filter(Boolean);
  return <section aria-label="Target context" className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
    {context.purpose ? <p className="min-w-0 flex-1 basis-80 line-clamp-2 break-words text-muted-foreground-1" title={context.purpose}><span className="font-medium text-foreground">Purpose</span> {context.purpose}</p>
      : <p className="min-w-0 flex-1 text-muted-foreground-2">No purpose set.</p>}
    {counts.length ? <Button type="button" size="sm" variant="chip" onClick={() => setOpen(true)}>{counts.join(" · ")}</Button> : null}
    {context.tools.length ? <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}><Wrench aria-hidden="true" className="size-4" />Tools {context.tools.length}{called ? <span className="text-muted-foreground-2"> · {called} called</span> : null}</Button> : null}
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Target context</DialogTitle>
          <DialogDescription>What the run was told about the target, the rules it checked and the fake tools an agent target was offered.</DialogDescription>
        </DialogHeader>
        <ContextDetails context={context} />
      </DialogContent>
    </Dialog>
  </section>;
}
