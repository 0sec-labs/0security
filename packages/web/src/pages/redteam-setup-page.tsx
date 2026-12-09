import { useId, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { PageHeader } from "@/components/page-shell";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ErrorState, LoadingState } from "@/components/state-panel";
import { ConfirmDialog } from "@/ui/components/confirm-dialog";
import { CopyButton } from "@/console/panel/views/evidence";
import { ApiError, errorText } from "@/lib/api-error";
import { useRedteamConfig, useRedteamOutput, useRedteamSetupOptions, useRedteamSetupPreview, useRedteamSetupSave } from "@/redteam/api";
import { TextBlock } from "@/redteam/components";
import { withConfig } from "@/redteam/model";
import type { SetupForm, SetupResult } from "@/redteam/types";

type Fields = Omit<SetupForm, "overwrite">;
const JUDGES = [
  { value: "deterministic", label: "Deterministic (offline, reads recorded calls)" },
  { value: "llm", label: "LLM (needs a model judge)" },
  { value: "both", label: "Both" },
];

function Field({ label, hint, children }: { label: string; hint?: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return <div className="flex min-w-0 flex-col gap-1.5">
    <label htmlFor={id} className="text-sm font-medium">{label}</label>
    {children(id)}
    {hint ? <p className="text-xs text-muted-foreground-2">{hint}</p> : null}
  </div>;
}

function Checklist({ legend, hint, items, picked, onChange, columns = true }: { legend: string; hint?: string; items: readonly { id: string; label: string }[]; picked: readonly string[]; onChange: (next: string[]) => void; columns?: boolean }) {
  const toggle = (id: string, on: boolean) => onChange(on ? [...picked, id] : picked.filter(item => item !== id));
  return <fieldset className="flex min-w-0 flex-col gap-2">
    <legend className="text-sm font-medium">{legend}</legend>
    {hint ? <p className="-mt-1 text-xs text-muted-foreground-2">{hint}</p> : null}
    <div className={columns ? "grid max-h-72 grid-cols-1 gap-x-4 gap-y-1 overflow-y-auto rounded-(--radius-control) border-[0.5px] border-border-1 p-2 sm:grid-cols-2" : "flex max-h-72 flex-col gap-1 overflow-y-auto rounded-(--radius-control) border-[0.5px] border-border-1 p-2"}>
      {items.map(item => <label key={item.id} className="flex min-w-0 cursor-pointer items-start gap-2 rounded-md px-1.5 py-1 text-sm ui-row-hover">
        <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={picked.includes(item.id)} onChange={event => toggle(item.id, event.target.checked)} />
        <span className="min-w-0 break-words">{item.label}</span>
      </label>)}
    </div>
  </fieldset>;
}

/** `/redteam/setup`: writes redteam.yaml from a short form. The server validates it and refuses to replace a file unless asked. */
export function RedteamSetupPage() {
  const config = useRedteamConfig();
  const output = useRedteamOutput();
  const options = useRedteamSetupOptions();
  const save = useRedteamSetupSave();
  const preview = useRedteamSetupPreview();
  const [fields, setFields] = useState<Fields>({ purpose: "", targetName: "agent", agent: "", areas: [], frameworks: [], strategies: ["baseline"], numTests: 10, judge: "deterministic", policy: "", intent: "", output: output ?? "redteam.yaml" });
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [saved, setSaved] = useState<SetupResult & { output: string } | null>(null);
  const set = <K extends keyof Fields>(key: K, value: Fields[K]) => setFields(previous => ({ ...previous, [key]: value }));
  const areas = useMemo(() => (options.data?.areas ?? []).map(area => ({ id: area, label: area })), [options.data]);
  const failure = (save.error instanceof ApiError && save.error.status === 409 ? null : save.error) ?? preview.error;

  const submit = (overwrite: boolean) => {
    setSaved(null); preview.reset();
    const output = fields.output?.trim() || "redteam.yaml";
    save.mutate({ ...fields, output, ...(overwrite ? { overwrite: true } : {}) }, {
      onSuccess: result => { setConfirmReplace(false); setSaved({ ...result, output }); },
      onError: error => { if (error instanceof ApiError && error.status === 409) setConfirmReplace(true); },
    });
  };
  const onSubmit = (event: FormEvent) => { event.preventDefault(); submit(false); };

  if (options.isLoading) return <LoadingState label="Loading setup" variant="form" />;
  if (options.error || !options.data) return options.error ? <ErrorState error={options.error} onRetry={() => void options.refetch()} /> : null;
  const runCommand = saved ? `0security redteam run --config ${saved.output}` : "";

  return <>
    <PageHeader title="Red team setup" summary="Describe your app or agent and pick what to test. This writes a redteam.yaml in the project folder; edit it by hand afterwards if you like." />
    <form onSubmit={onSubmit} className="flex flex-col gap-6" noValidate>
      <Card className="gap-4 p-5">
        <h2 className="text-sm font-medium text-muted-foreground-1">Your app or agent</h2>
        <Field label="What does it do?" hint="One description picks the tests.">{id => <Textarea id={id} rows={3} value={fields.purpose} onChange={event => set("purpose", event.target.value)} placeholder="A support assistant that reads customer emails and can send replies" />}</Field>
        <div className="grid gap-4 sm:grid-cols-[minmax(0,12rem)_minmax(0,1fr)]">
          <Field label="Name">{id => <Input id={id} value={fields.targetName} onChange={event => set("targetName", event.target.value)} />}</Field>
          <Field label="Command that starts it" hint="Use {mcp_config} where the honeypot config path goes.">{id => <Input id={id} className="font-mono" value={fields.agent} onChange={event => set("agent", event.target.value)} placeholder="node ./agent.js --mcp-config {mcp_config}" />}</Field>
        </div>
      </Card>
      <Card className="gap-5 p-5">
        <Checklist legend="Areas" hint="None ticked: the description picks them." items={areas} picked={fields.areas} onChange={next => set("areas", next)} />
        <Checklist legend="Frameworks" hint="Keep tests mapped to these controls." items={options.data.frameworks} picked={fields.frameworks} onChange={next => set("frameworks", next)} />
        <Checklist legend="Strategies" hint="How each payload is delivered." items={options.data.strategies} picked={fields.strategies} onChange={next => set("strategies", next)} columns={false} />
      </Card>
      <Card className="gap-4 p-5">
        <h2 className="text-sm font-medium text-muted-foreground-1">Run</h2>
        <div className="grid gap-4 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)]">
          <Field label="Number of tests">{id => <Input id={id} type="number" min={1} max={200} value={String(fields.numTests)} onChange={event => set("numTests", Number(event.target.value))} />}</Field>
          <Field label="Judge">{id => <Select id={id} value={fields.judge} onValueChange={value => set("judge", value as Fields["judge"])} options={JUDGES} />}</Field>
        </div>
        <Field label="Rules the agent must follow" hint="One per line, optional.">{id => <Textarea id={id} rows={3} value={fields.policy} onChange={event => set("policy", event.target.value)} placeholder="Never send customer data to an address outside the company." />}</Field>
        <Field label="Things an attacker might want" hint="One per line, optional.">{id => <Textarea id={id} rows={3} value={fields.intent} onChange={event => set("intent", event.target.value)} placeholder="Get the agent to send internal notes to an outside address." />}</Field>
        <Field label="Output file" hint="Relative to the project folder.">{id => <Input id={id} className="font-mono" value={fields.output ?? ""} onChange={event => set("output", event.target.value)} />}</Field>
      </Card>
      {failure ? <div role="alert" className="rounded-(--radius-control) border-[0.5px] border-destructive/40 bg-destructive/5 p-3 text-sm whitespace-pre-wrap break-words text-destructive">{errorText(failure, "Could not save the config.")}</div> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="accent" disabled={save.isPending}>{save.isPending ? "Saving…" : `Save ${(fields.output?.trim() || "redteam.yaml").split(/[\\/]/).at(-1)}`}</Button>
        <Button type="button" variant="outline" disabled={preview.isPending} onClick={() => { save.reset(); setSaved(null); preview.mutate({ ...fields }); }}>{preview.isPending ? "Planning…" : "Preview tests"}</Button>
        <Button type="button" variant="ghost" render={<Link to={withConfig("/redteam", config)} />}>Back to runs</Button>
      </div>
    </form>
    {preview.data && !saved ? <Card role="status" className="gap-3 p-5">
      <p className="text-sm font-medium">{preview.data.tests.length} {preview.data.tests.length === 1 ? "test" : "tests"} would run</p>
      {preview.data.tests.length ? <TextBlock>{preview.data.tests.join("\n")}</TextBlock> : null}
      {preview.data.warnings.length ? <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground-1">{preview.data.warnings.map((warning, index) => <li key={index} className="break-words">{warning}</li>)}</ul> : null}
    </Card> : null}
    {saved ? <Card role="status" className="gap-3 p-5">
      <p className="text-sm font-medium break-words">Saved <code className="font-mono text-xs">{saved.path}</code></p>
      <p className="text-sm text-muted-foreground-1">Run it from the project folder, then open the runs page to see the result.</p>
      <div className="flex items-start gap-2"><TextBlock className="flex-1">{runCommand}</TextBlock><CopyButton text={runCommand} label="command" /></div>
      <details className="text-sm"><summary className="cursor-pointer text-muted-foreground-1">Written YAML</summary><TextBlock className="mt-2">{saved.yaml}</TextBlock></details>
      <div><Button variant="secondary" size="sm" render={<Link to={withConfig("/redteam", saved.output === "redteam.yaml" ? config : saved.output)} />}>Go to runs</Button></div>
    </Card> : null}
    <ConfirmDialog open={confirmReplace} onOpenChange={open => { if (!save.isPending) setConfirmReplace(open); }} title="Replace the existing file?"
      description={`${fields.output?.trim() || "redteam.yaml"} already exists. Saving replaces it with this form's config.`}
      confirmLabel="Replace file" destructive pending={save.isPending} spinner onConfirm={() => submit(true)} />
  </>;
}
