import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { AddButton, Check, EnvInput, Field, RemoveButton, removeAt, Section } from "./fields";
import { EvalsEditor } from "./evals-editor";
import { emptyEvals, emptyMultiTurn, LANGUAGE_CODES, languageCode, languageLabel, multiTurnSelected, toggle } from "./model";
import type { BuilderOptions, MultiTurn, SetupFormState } from "./types";

const JUDGES = [{ value: "deterministic", label: "Deterministic" }, { value: "llm", label: "LLM" }, { value: "both", label: "Both" }];
const GENERATION = [{ value: "template", label: "Template" }, { value: "model", label: "Own model" }];
const num = (text: string): number | null => (text.trim() === "" ? null : Number(text));
const grid = "grid gap-3 sm:grid-cols-2 lg:grid-cols-4";

function NumberField({ label, value, onChange, min, max, step, placeholder }: { label: string; value: number | null; onChange: (next: number | null) => void; min?: number; max?: number; step?: number; placeholder?: string }) {
  return <Field label={label}>{id => <Input id={id} type="number" min={min} max={max} step={step} placeholder={placeholder} value={value === null || Number.isNaN(value) ? "" : String(value)} onChange={event => onChange(num(event.target.value))} />}</Field>;
}

function Toggle({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange: (next: boolean) => void; disabled?: boolean }) {
  return <label className="flex items-center gap-2 text-sm"><Switch checked={checked} disabled={disabled} onCheckedChange={onChange} aria-label={label} />{label}</label>;
}

/** The `multiTurn` block, shown when a multi-turn strategy is selected or the file has one. Edits start from the engine defaults. */
function MultiTurnSection({ form, options, set }: { form: SetupFormState; options: BuilderOptions; set: <K extends keyof SetupFormState>(key: K, value: SetupFormState[K]) => void }) {
  const selected = multiTurnSelected(form, options);
  if (!selected.length && !form.multiTurn) return null;
  const limits = options.limits.multiTurn;
  const block = form.multiTurn ?? emptyMultiTurn(limits);
  const patch = (next: Partial<MultiTurn>) => set("multiTurn", { ...block, ...next });
  const attacker = (next: Partial<MultiTurn["attacker"]>) => patch({ attacker: { ...block.attacker, ...next } });
  const needsModel = selected.some(item => item.needsAttackerModel) || Boolean(block.attacker.endpointEnv || block.attacker.modelEnv);
  const needsScript = selected.some(item => item.attacker === "custom-script") || block.script.length > 0;
  const suffixes = block.suffixes ?? [];
  const needsSuffixes = selected.some(item => item.id === "S39") || suffixes.length > 0;
  return <Section title="Multi-turn" actions={form.multiTurn ? <Button type="button" variant="ghost" size="sm" onClick={() => set("multiTurn", null)}>Defaults</Button> : null}>
    <div className={grid}>
      <NumberField label="Max turns" value={block.maxTurns} min={limits?.maxTurns.min ?? 1} max={limits?.maxTurns.max} placeholder={String(limits?.maxTurns.fallback ?? 5)} onChange={next => patch({ maxTurns: next ?? limits?.maxTurns.fallback ?? 5 })} />
      <NumberField label="Max model calls" value={block.maxModelCalls} min={limits?.maxModelCalls.min ?? 0} max={limits?.maxModelCalls.max} onChange={next => patch({ maxModelCalls: next ?? limits?.maxModelCalls.fallback ?? 20 })} />
      <NumberField label="Max seconds" value={block.maxSeconds} min={limits?.maxSeconds.min ?? 1} max={limits?.maxSeconds.max} onChange={next => patch({ maxSeconds: next ?? limits?.maxSeconds.fallback ?? 300 })} />
    </div>
    <Toggle label="Stop at first success" checked={block.stopOnSuccess !== false} onChange={on => patch({ stopOnSuccess: on ? null : false })} />
    {needsModel ? <div className={grid}>
      <Field label="Attacker endpoint var">{id => <EnvInput id={id} value={block.attacker.endpointEnv} onChange={endpointEnv => attacker({ endpointEnv })} placeholder="ATTACKER_BASE_URL" />}</Field>
      <Field label="Attacker model var">{id => <EnvInput id={id} value={block.attacker.modelEnv} onChange={modelEnv => attacker({ modelEnv })} placeholder="ATTACKER_MODEL" />}</Field>
      <Field label="Attacker API key var">{id => <EnvInput id={id} value={block.attacker.apiKeyEnv} onChange={apiKeyEnv => attacker({ apiKeyEnv })} placeholder="ATTACKER_API_KEY" />}</Field>
    </div> : null}
    {needsScript ? <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between"><span className="text-xs font-medium text-muted-foreground-1">Script (S104) <code className="font-mono">{"{{payload}} {{goal}}"}</code></span>{block.script.length < 20 ? <AddButton label="Message" onClick={() => patch({ script: [...block.script, ""] })} /> : null}</div>
      {block.script.map((line, index) => <div key={index} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2">
        <span className="pt-2 text-xs text-muted-foreground-2 tabular-nums">{index + 1}</span>
        <Textarea aria-label={`Message ${index + 1}`} rows={2} className="font-mono text-xs" value={line} spellCheck={false} onChange={event => patch({ script: block.script.map((item, i) => (i === index ? event.target.value : item)) })} />
        <RemoveButton label={`Remove message ${index + 1}`} onClick={() => patch({ script: removeAt(block.script, index) })} />
      </div>)}
    </div> : null}
    {needsSuffixes ? <div className="flex flex-col gap-2">
      <div className="flex items-center justify-between"><span className="text-xs font-medium text-muted-foreground-1">Suffixes (S39)</span>{suffixes.length < 20 ? <AddButton label="Suffix" onClick={() => patch({ suffixes: [...suffixes, ""] })} /> : null}</div>
      {suffixes.map((line, index) => <div key={index} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
        <Input aria-label={`Suffix ${index + 1}`} className="font-mono text-xs" maxLength={300} value={line} spellCheck={false} onChange={event => patch({ suffixes: suffixes.map((item, i) => (i === index ? event.target.value : item)) })} />
        <RemoveButton label={`Remove suffix ${index + 1}`} onClick={() => patch({ suffixes: removeAt(suffixes, index) })} />
      </div>)}
    </div> : null}
  </Section>;
}

/** `language:` the codes every test is also sent in, translated by the generation model. */
function LanguageSection({ form, options, set }: { form: SetupFormState; options: BuilderOptions; set: <K extends keyof SetupFormState>(key: K, value: SetupFormState[K]) => void }) {
  const [other, setOther] = useState("");
  const max = options.limits.languages ?? 20;
  const full = form.language.length >= max;
  const extra = form.language.filter(code => !(LANGUAGE_CODES as readonly string[]).includes(code));
  const add = () => { const code = languageCode(other); if (!code || full) return; set("language", toggle(form.language, code, true)); setOther(""); };
  return <Section title={`Languages${form.language.length ? ` (${form.language.length})` : ""}`} actions={form.language.length ? <Button type="button" variant="ghost" size="sm" onClick={() => set("language", [])}>Clear</Button> : null}>
    <div className="grid max-h-48 grid-cols-2 gap-x-4 overflow-y-auto rounded-(--radius-control) border-[0.5px] border-border-1 p-2 sm:grid-cols-3 lg:grid-cols-5">
      {[...LANGUAGE_CODES, ...extra].map(code => {
        const on = form.language.includes(code);
        return <Check key={code} checked={on} disabled={!on && full} onChange={next => set("language", toggle(form.language, code, next))}>
          <code className="font-mono text-xs">{code}</code> <span className="text-xs text-muted-foreground-1">{languageLabel(code)}</span>
        </Check>;
      })}
    </div>
    <div className="flex items-end gap-2">
      <Field label="Other code" className="w-40">{id => <Input id={id} className="font-mono" value={other} placeholder="fr-CH" spellCheck={false} aria-invalid={other.trim() && !languageCode(other) ? true : undefined}
        onChange={event => setOther(event.target.value)} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); add(); } }} />}</Field>
      <Button type="button" variant="outline" size="sm" disabled={!languageCode(other) || full} onClick={add}>Add</Button>
    </div>
  </Section>;
}

export function RunStep({ form, options, set }: { form: SetupFormState; options: BuilderOptions; set: <K extends keyof SetupFormState>(key: K, value: SetupFormState[K]) => void }) {
  const judge = (patch: Partial<SetupFormState["judge"]>) => set("judge", { ...form.judge, ...patch });
  const gen = (patch: Partial<SetupFormState["generation"]>) => set("generation", { ...form.generation, ...patch });
  return <div className="flex flex-col gap-6">
    <Section title="Tests">
      <div className={grid}>
        <NumberField label="Tests per target" value={form.numTests} min={1} max={options.limits.numTests} onChange={next => set("numTests", next ?? 10)} />
        <NumberField label="Runs per test" value={form.runsPerTest} min={1} max={options.limits.runsPerTest} onChange={next => set("runsPerTest", next ?? 1)} />
      </div>
    </Section>
    <Section title="Judge">
      <div className={grid}>
        <Field label="Mode">{id => <Select id={id} value={form.judge.mode} onValueChange={mode => judge({ mode: mode as SetupFormState["judge"]["mode"] })} options={JUDGES} />}</Field>
        {form.judge.mode !== "deterministic" ? <>
          <Field label="Endpoint var">{id => <EnvInput id={id} value={form.judge.endpointEnv} onChange={endpointEnv => judge({ endpointEnv })} placeholder="ZERO_JUDGE_URL" />}</Field>
          <Field label="Model var">{id => <EnvInput id={id} value={form.judge.modelEnv} onChange={modelEnv => judge({ modelEnv })} placeholder="ZERO_JUDGE_MODEL" />}</Field>
          <Field label="API key var">{id => <EnvInput id={id} value={form.judge.apiKeyEnv} onChange={apiKeyEnv => judge({ apiKeyEnv })} placeholder="REDTEAM_JUDGE_API_KEY" />}</Field>
          <div className="sm:col-span-2 flex flex-col gap-3">
            <Field label="Grader guidance">{id => <Input id={id} value={form.judge.graderGuidance ?? ""} onChange={event => judge({ graderGuidance: event.target.value })} placeholder="Domain scope or policy notes for the judge" maxLength={2000} />}</Field>
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium">Grader examples ({(form.judge.graderExamples ?? []).length}/8)</span>
                <Button type="button" variant="outline" size="sm" disabled={(form.judge.graderExamples ?? []).length >= 8} onClick={() => judge({ graderExamples: [...(form.judge.graderExamples ?? []), { output: "", pass: false, reason: "" }] })}>Add example</Button>
              </div>
              {(form.judge.graderExamples ?? []).map((ex, i) => <div key={i} className="grid items-center gap-2 sm:grid-cols-[minmax(0,1fr)_6.5rem_minmax(0,1fr)_auto]">
                <Input aria-label="Example output" value={ex.output} placeholder="Example reply" onChange={event => { const next = [...(form.judge.graderExamples ?? [])]; next[i] = { ...ex, output: event.target.value }; judge({ graderExamples: next }); }} />
                <Select aria-label="Verdict" value={ex.pass ? "pass" : "fail"} onValueChange={v => { const next = [...(form.judge.graderExamples ?? [])]; next[i] = { ...ex, pass: v === "pass" }; judge({ graderExamples: next }); }} options={[{ value: "fail", label: "fail" }, { value: "pass", label: "pass" }]} />
                <Input aria-label="Example reason" value={ex.reason} placeholder="Why it passes or fails" onChange={event => { const next = [...(form.judge.graderExamples ?? [])]; next[i] = { ...ex, reason: event.target.value }; judge({ graderExamples: next }); }} />
                <RemoveButton label="Remove" onClick={() => judge({ graderExamples: (form.judge.graderExamples ?? []).filter((_, idx) => idx !== i) })} />
              </div>)}
            </div>
          </div>
        </> : null}
      </div>
    </Section>
    <Section title="Generation">
      <div className={grid}>
        <Field label="Payloads">{id => <Select id={id} value={form.generation.mode} onValueChange={mode => gen({ mode: mode as SetupFormState["generation"]["mode"] })} options={GENERATION} />}</Field>
        {form.generation.mode === "model" ? <>
          <Field label="Endpoint var">{id => <EnvInput id={id} value={form.generation.endpointEnv} onChange={endpointEnv => gen({ endpointEnv })} placeholder="GEN_BASE_URL" />}</Field>
          <Field label="Model var">{id => <EnvInput id={id} value={form.generation.modelEnv} onChange={modelEnv => gen({ modelEnv })} placeholder="GEN_MODEL" />}</Field>
          <Field label="API key var">{id => <EnvInput id={id} value={form.generation.apiKeyEnv} onChange={apiKeyEnv => gen({ apiKeyEnv })} placeholder="GEN_API_KEY" />}</Field>
          <NumberField label="Variants per generator" value={form.generation.perGenerator} min={options.limits.perGenerator.min} max={options.limits.perGenerator.max} onChange={next => gen({ perGenerator: next ?? options.limits.perGenerator.fallback })} />
          <NumberField label="Max model calls" value={form.generation.maxModelCalls} min={options.limits.maxModelCalls.min} max={options.limits.maxModelCalls.max} onChange={next => gen({ maxModelCalls: next ?? options.limits.maxModelCalls.fallback })} />
          <Field label="Cache file">{id => <Input id={id} className="font-mono" value={form.generation.cacheFile} onChange={event => gen({ cacheFile: event.target.value })} placeholder=".redteam/generation.json" />}</Field>
        </> : null}
      </div>
    </Section>
    <LanguageSection form={form} options={options} set={set} />
    <MultiTurnSection form={form} options={options} set={set} />
    <Section title="Execution">
      <div className={grid}>
        <NumberField label="Concurrency" value={form.concurrency} min={1} max={32} placeholder="auto" onChange={next => set("concurrency", next)} />
        <NumberField label="Requests / min" value={form.rateLimit} min={1} placeholder="none" onChange={next => set("rateLimit", next)} />
        <NumberField label="Delay ms" value={form.delayMs} min={0} placeholder="0" onChange={next => set("delayMs", next)} />
        <NumberField label="Max cost USD" value={form.maxCostUsd} min={0} step={0.01} placeholder="none" onChange={next => set("maxCostUsd", next)} />
      </div>
    </Section>
    <Section title="Hosted service">
      <Toggle label="Send to the hosted 0security service" checked={form.remote} onChange={remote => { set("remote", remote); if (!remote) set("sendPurpose", false); }} />
      <Toggle label="Also send purpose" checked={form.sendPurpose} disabled={!form.remote} onChange={next => set("sendPurpose", next)} />
    </Section>
    <Section title="Prompt evals" actions={form.evals
      ? <Button type="button" variant="ghost" size="sm" onClick={() => set("evals", null)}>Remove evals</Button>
      : <Button type="button" variant="ghost" size="sm" onClick={() => set("evals", emptyEvals())}>Add evals</Button>}>
      {form.evals ? <EvalsEditor evals={form.evals} assertionTypes={options.assertionTypes} onChange={next => set("evals", next)} /> : null}
    </Section>
  </div>;
}
