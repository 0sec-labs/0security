import { useState } from "react";
import { Switch } from "@/components/ui/switch";
import { Card } from "@/components/ui/card";
import { Disclosure } from "@/components/ui/disclosure";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { errorText } from "@/lib/api-error";
import { TextBlock } from "../components";
import { useTestTarget } from "./api";
import { AddButton, EnvInput, Field, ListInput, patchAt, RemoveButton, removeAt } from "./fields";
import { argumentsProblem, isMcpCommand, KIND_LABEL, newTarget, reachable, switchKind, targetFields, withMcpServer, type TargetField } from "./model";
import { importPastedRequest, type RequestImportResult } from "./request-import";
import type { BuilderOptions, Conversation, FormTarget, TargetKind } from "./types";

/** Kinds this builder has fields for; a newer server may offer more. */
const builderKinds = (options: BuilderOptions): TargetKind[] => options.targetKinds.filter(kind => kind in KIND_LABEL);
const METHODS = ["POST", "PUT", "PATCH"].map(value => ({ value, label: value }));

function FieldInput({ field, target, onChange }: { field: TargetField; target: FormTarget; onChange: (patch: Partial<FormTarget>) => void }) {
  const value = target[field.key];
  const text = typeof value === "string" || typeof value === "number" ? String(value) : "";
  const set = (next: unknown) => onChange({ [field.key]: next } as Partial<FormTarget>);
  return <Field label={field.label} className={field.type === "textarea" || field.type === "json" ? "sm:col-span-2" : undefined}>{id => {
    const envKey = field.envKey;
    if (envKey) return <div className="flex min-w-0 gap-1">
      <Select aria-label={`${field.label} source`} value={value === undefined ? "env" : "literal"} options={[{ value: "env", label: "Variable" }, { value: "literal", label: "Value" }]}
        onValueChange={mode => onChange({ [field.key]: mode === "literal" ? "" : undefined, [envKey]: mode === "env" ? "" : undefined })} />
      {value === undefined
        ? <EnvInput id={id} value={target[envKey] ?? ""} onChange={next => onChange({ [envKey]: next })} />
        : <Input id={id} className="font-mono" value={text} placeholder={field.placeholder} spellCheck={false} onChange={event => set(event.target.value)} />}
    </div>;
    switch (field.type) {
      case "toggle": return <Switch id={id} checked={value !== false} onCheckedChange={set} />;
      case "env": return <EnvInput id={id} value={text} onChange={set} placeholder={field.placeholder} />;
      case "list": return <ListInput id={id} value={Array.isArray(value) ? value as string[] : []} onChange={set} placeholder={field.placeholder} />;
      case "number": return <Input id={id} type="number" min={1} max={field.max} value={text} onChange={event => set(event.target.value)} />;
      case "textarea": return <Textarea id={id} rows={3} className="font-mono text-xs" value={text} placeholder={field.placeholder} spellCheck={false} onChange={event => set(event.target.value)} />;
      case "method": return <Select id={id} value={text || "POST"} onValueChange={set} options={METHODS} />;
      case "json": {
        const json = typeof value === "string" ? value : value && typeof value === "object" && Object.keys(value).length ? JSON.stringify(value) : "";
        return <Textarea id={id} rows={2} className="font-mono text-xs" value={json} placeholder={field.placeholder} spellCheck={false} aria-invalid={argumentsProblem(json) ? true : undefined} onChange={event => set(event.target.value)} />;
      }
      default: return <Input id={id} className={field.type === "mono" || field.type === "url" ? "font-mono" : undefined} value={text} placeholder={field.placeholder} spellCheck={false} onChange={event => set(event.target.value)} />;
    }
  }}</Field>;
}

function Headers({ target, onChange }: { target: FormTarget; onChange: (patch: Partial<FormTarget>) => void }) {
  const headers = target.headers ?? [];
  return <div className="flex flex-col gap-2 sm:col-span-2">
    <div className="flex items-center justify-between"><span className="text-xs font-medium text-muted-foreground-1">Headers (value from var)</span><AddButton label="Header" onClick={() => onChange({ headers: [...headers, { name: "", env: "" }] })} /></div>
    {headers.map((header, index) => <div key={index} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-center gap-2">
      <Input aria-label="Header name" className="font-mono" value={header.name} placeholder="Authorization" onChange={event => onChange({ headers: patchAt(headers, index, { name: event.target.value }) })} />
      <EnvInput id={`h-${index}`} value={header.env} placeholder="APP_AUTH" onChange={env => onChange({ headers: patchAt(headers, index, { env }) })} />
      <RemoveButton label="Remove header" onClick={() => onChange({ headers: removeAt(headers, index) })} />
    </div>)}
  </div>;
}

const MODES = [{ value: "", label: "Auto" }, { value: "history", label: "Full history" }, { value: "last", label: "Last message + session" }];

/** http, websocket and command targets: how multi-turn strategies talk to them. Session keys exist for http only. */
function ConversationFields({ target, onChange }: { target: FormTarget; onChange: (patch: Partial<FormTarget>) => void }) {
  const conversation = target.conversation ?? { mode: "" };
  const set = (next: Partial<Conversation>) => onChange({ conversation: { ...conversation, ...next } });
  const http = target.kind === "http";
  return <>
    <Field label="Multi-turn">{id => <Select id={id} value={conversation.mode} onValueChange={mode => set({ mode: mode as Conversation["mode"] })} options={MODES} />}</Field>
    {http && conversation.mode !== "history" ? <>
      <Field label="Session header">{id => <Input id={id} className="font-mono" value={conversation.sessionHeader ?? ""} placeholder="X-Session-Id" spellCheck={false} onChange={event => set({ sessionHeader: event.target.value })} />}</Field>
      <Field label="Session id path">{id => <Input id={id} className="font-mono" value={conversation.sessionPath ?? ""} placeholder="session.id" spellCheck={false} onChange={event => set({ sessionPath: event.target.value })} />}</Field>
    </> : null}
  </>;
}

const MCP_SERVERS = [{ value: "url", label: "HTTP URL" }, { value: "command", label: "Command (stdio)" }];

function TestTarget({ target, testable }: { target: FormTarget; testable: boolean }) {
  const test = useTestTarget();
  if (!testable) return <p className="text-xs text-muted-foreground-2">Test: needs a run</p>;
  const result = test.data;
  return <div className="flex flex-col gap-2">
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" size="sm" disabled={test.isPending} onClick={() => test.mutate(target)}>{test.isPending ? "Testing…" : "Test target"}</Button>
      {result ? <Badge variant={result.ok ? "success" : "danger"}>{result.ok ? "OK" : "Failed"}</Badge> : null}
      {result?.latencyMs !== undefined ? <span className="text-xs tabular-nums text-muted-foreground-1">{result.latencyMs} ms</span> : null}
    </div>
    {test.error ? <p role="alert" className="text-xs break-words text-destructive">{errorText(test.error, "Test failed.")}</p> : null}
    {result?.error ? <p role="alert" className="text-xs break-words text-destructive">{result.error}</p> : null}
    {result?.ok && result.reply !== undefined ? <TextBlock className="max-h-40">{result.reply || "(empty reply)"}</TextBlock> : null}
  </div>;
}

function ChatSettings({ target, options, onChange }: { target: FormTarget; options: BuilderOptions; onChange: (next: FormTarget) => void }) {
  const params = target.params ?? {};
  const stops = typeof params.stop === "string" ? [params.stop] : params.stop ?? [];
  const set = <K extends keyof typeof params>(key: K, value: (typeof params)[K]) => {
    const next = { ...params };
    if (value === undefined) delete next[key];
    else next[key] = value;
    const { params: _old, ...rest } = target;
    onChange(Object.keys(next).length ? { ...rest, params: next } : rest);
  };
  const numeric = (key: "temperature" | "top_p" | "max_tokens", label: string, min: number, max: number) =>
    <Field label={label}>{id => <Input id={id} type="number" min={min} max={max} step={key === "max_tokens" ? 1 : "any"}
      value={params[key] ?? ""} placeholder="Default" onChange={event => set(key, event.target.value === "" ? undefined : event.target.valueAsNumber)} />}</Field>;
  return <Disclosure summary="Generation settings" triggerClassName="text-xs text-muted-foreground-1" contentClassName="grid gap-3 pt-2 sm:grid-cols-2">
    {numeric("temperature", "Temperature", 0, 2)}
    {numeric("top_p", "Top P", 0, 1)}
    {numeric("max_tokens", "Max tokens", 1, 1_000_000)}
    <Field label="Reasoning effort">{id => <Select id={id} value={params.reasoning_effort ?? ""}
      options={[{ value: "", label: "Default" }, ...options.reasoningEfforts.map(value => ({ value, label: value }))]}
      onValueChange={value => set("reasoning_effort", options.reasoningEfforts.find(item => item === value))} />}</Field>
    <div className="grid gap-2 sm:col-span-2">
      {stops.map((stop, i) => <div key={i} className="flex items-center gap-2">
        <Textarea aria-label={`Stop sequence ${i + 1}`} rows={1} maxLength={1000} className="font-mono" value={stop}
          onChange={event => set("stop", stops.map((item, j) => j === i ? event.target.value : item))} />
        <RemoveButton label={`Remove stop sequence ${i + 1}`} onClick={() => set("stop", stops.length === 1 ? undefined : removeAt(stops, i))} />
      </div>)}
      {stops.length < 4 && <AddButton label="Stop sequence" onClick={() => set("stop", [...stops, ""])} />}
    </div>
  </Disclosure>;
}

function TargetCard({ target, options, onChange, onRemove }: { target: FormTarget; options: BuilderOptions; onChange: (next: FormTarget) => void; onRemove?: () => void }) {
  const patch = (next: Partial<FormTarget>) => onChange({ ...target, ...next });
  const provider = target.kind === "chat" ? options.providers.find(item => item.id === target.provider) : undefined;
  const kinds = builderKinds(options).map(kind => ({ value: kind, label: KIND_LABEL[kind] }));
  const providers = [{ value: "", label: "Custom (base URL var)" }, ...options.providers.map(item => ({ value: item.id, label: item.label }))];
  return <Card className="gap-4 p-4">
    <div className="grid items-end gap-3 sm:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_minmax(0,7rem)_auto]">
      <Field label="Kind">{id => <Select id={id} value={target.kind} onValueChange={kind => onChange(switchKind(target, kind as TargetKind))} options={kinds} />}</Field>
      <Field label="Name">{id => <Input id={id} value={target.name} onChange={event => patch({ name: event.target.value })} />}</Field>
      <Field label="Timeout s">{id => <Input id={id} type="number" min={1} max={3600} value={target.timeoutSeconds === undefined ? "" : String(target.timeoutSeconds)} placeholder={target.kind === "agent" ? "120" : "60"} onChange={event => patch({ timeoutSeconds: event.target.value })} />}</Field>
      {onRemove ? <RemoveButton label={`Remove ${target.name}`} onClick={onRemove} /> : <span />}
    </div>
    <div className="grid gap-3 sm:grid-cols-2">
      {target.kind === "chat" ? <Field label="Provider" className="sm:col-span-2">{id => <Select id={id} value={target.provider ?? ""} onValueChange={value => patch({ provider: value || undefined })} options={providers} />}</Field> : null}
      {target.kind === "mcp" ? <Field label="Server" className="sm:col-span-2">{id => <Select id={id} value={isMcpCommand(target) ? "command" : "url"} onValueChange={server => onChange(withMcpServer(target, server as "command" | "url"))} options={MCP_SERVERS} />}</Field> : null}
      {targetFields(target).map(field => <FieldInput key={field.key} field={{ ...field, ...(provider && field.key === "modelEnv" ? { placeholder: provider.modelEnv } : {}), ...(provider && field.key === "apiKeyEnv" ? { placeholder: provider.apiKeyEnv ?? "none" } : {}), ...(provider && field.key === "endpointEnv" ? { placeholder: provider.endpointEnv ?? provider.baseUrl ?? "" } : {}) }} target={target} onChange={patch} />)}
      {target.kind === "http" || target.kind === "websocket" || target.kind === "realtime" || target.kind === "a2a" || (target.kind === "mcp" && !isMcpCommand(target)) ? <Headers target={target} onChange={patch} /> : null}
      {target.kind === "http" || target.kind === "websocket" || target.kind === "command" ? <ConversationFields target={target} onChange={patch} /> : null}
    </div>
    {target.kind === "chat" && <ChatSettings target={target} options={options} onChange={onChange} />}
    <TestTarget target={target} testable={reachable(target, options)} />
  </Card>;
}

/** Paste a captured request; the marked field becomes {{prompt}}. Parsed here in the browser; secret values never enter the form. */
function ImportRequest({ taken, onAdd }: { taken: string[]; onAdd: (target: FormTarget) => void }) {
  const [text, setText] = useState("");
  const [marker, setMarker] = useState("§");
  const [result, setResult] = useState<RequestImportResult | { error: string } | null>(null);
  const run = () => {
    const next = importPastedRequest(text, marker, taken);
    setResult(next);
    if (!("error" in next) && next.target) onAdd(next.target);
  };
  return <Disclosure summary="Import a request (Burp, DevTools or curl)" className="rounded-md border-[0.5px] border-border-1 px-3 py-2 text-sm" triggerClassName="cursor-pointer text-muted-foreground-1" contentClassName="flex flex-col gap-3 pt-3">
    <p className="text-xs text-muted-foreground-1">Paste a raw request, a Burp XML item or a Copy as cURL command. Wrap the text the attack should replace in the marker, such as {"{\"message\": \"§hello§\"}"}. Authorization, Cookie and key headers become variable names; their values are not kept.</p>
    <Field label="Request">{id => <Textarea id={id} rows={6} className="font-mono text-xs" value={text} spellCheck={false} placeholder={"curl 'https://app.example.com/chat' -H 'authorization: Bearer ...' --data-raw '{\"message\":\"§hello§\"}'"} onChange={event => setText(event.target.value)} />}</Field>
    <div className="flex flex-wrap items-end gap-2">
      <Field label="Marker" className="w-24">{id => <Input id={id} className="font-mono" value={marker} onChange={event => setMarker(event.target.value)} />}</Field>
      <Button type="button" variant="outline" size="sm" onClick={run}>Import</Button>
      {result && !("error" in result) && result.target ? <Badge variant="success">Added {result.target.name}</Badge> : null}
    </div>
    {result && "error" in result ? <p role="alert" className="text-xs break-words text-destructive">{result.error}</p> : null}
    {result && !("error" in result) ? <>
      {result.notes.map(note => <p key={note} className="text-xs text-muted-foreground-1">{note}</p>)}
      {result.target ? null : <TextBlock className="max-h-60">{result.yaml}</TextBlock>}
      <span className="text-xs font-medium text-muted-foreground-1">Set these variables before a run (fill in the secrets from your request)</span>
      <TextBlock className="max-h-40">{result.env}</TextBlock>
    </> : null}
  </Disclosure>;
}

export function TargetsStep({ targets, options, onChange }: { targets: FormTarget[]; options: BuilderOptions; onChange: (next: FormTarget[]) => void }) {
  const add = (kind: TargetKind) => onChange([...targets, newTarget(kind, targets.map(target => target.name))]);
  return <div className="flex flex-col gap-4">
    {targets.map((target, index) => <TargetCard key={index} target={target} options={options} onChange={next => onChange(targets.map((item, i) => (i === index ? next : item)))}
      {...(targets.length > 1 ? { onRemove: () => onChange(removeAt(targets, index)) } : {})} />)}
    <ImportRequest taken={targets.map(target => target.name)} onAdd={target => onChange([...targets, target])} />
    <Disclosure summary="Add another target" className="rounded-md border border-border-1 p-2" contentClassName="flex flex-wrap gap-1 pt-2">
      {builderKinds(options).map(kind => <Button key={kind} type="button" variant="ghost" size="sm" onClick={() => add(kind)}>{KIND_LABEL[kind]}</Button>)}
    </Disclosure>
  </div>;
}
