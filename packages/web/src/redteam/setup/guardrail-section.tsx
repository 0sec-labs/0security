import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { EnvInput, Field, ListInput, Section } from "./fields";
import { emptyGuardrail, guardrailBodyProblem } from "./model";
import type { BuilderOptions, Guardrail, GuardrailKind, SetupFormState } from "./types";

const KIND_LABEL: Record<GuardrailKind, string> = { "openai-moderation": "OpenAI moderation", http: "HTTP" };
const grid = "grid gap-3 sm:grid-cols-2 lg:grid-cols-4";

/** `guardrail:` the attack inputs and a benign set go to a moderation or guardrail endpoint; blocked attacks pass, blocked benign inputs count as over-blocking. */
export function GuardrailSection({ form, options, set }: { form: SetupFormState; options: Pick<BuilderOptions, "guardrailKinds">; set: <K extends keyof SetupFormState>(key: K, value: SetupFormState[K]) => void }) {
  const guard = form.guardrail;
  const kinds = (options.guardrailKinds ?? ["openai-moderation", "http"]).map(value => ({ value, label: KIND_LABEL[value] ?? value }));
  const patch = (next: Partial<Guardrail>) => { if (guard) set("guardrail", { ...guard, ...next }); };
  const body = guard ? (typeof guard.body === "string" ? guard.body : JSON.stringify(guard.body, null, 2)) : "";
  return <Section title="Guardrail" actions={guard
    ? <Button type="button" variant="ghost" size="sm" onClick={() => set("guardrail", null)}>Remove guardrail</Button>
    : <Button type="button" variant="ghost" size="sm" onClick={() => set("guardrail", emptyGuardrail())}>Add guardrail</Button>}>
    {guard ? <>
      <div className={grid}>
        <Field label="Kind">{id => <Select id={id} value={guard.kind} onValueChange={kind => set("guardrail", { ...emptyGuardrail(kind as GuardrailKind), benign: guard.benign, timeoutSeconds: guard.timeoutSeconds })} options={kinds} />}</Field>
        <Field label="Endpoint var">{id => <EnvInput id={id} value={guard.endpointEnv} onChange={endpointEnv => patch({ endpointEnv })} placeholder="GUARD_URL" />}</Field>
        <Field label="API key var">{id => <EnvInput id={id} value={guard.apiKeyEnv} onChange={apiKeyEnv => patch({ apiKeyEnv })} placeholder="GUARD_API_KEY" />}</Field>
        <Field label="Timeout s">{id => <Input id={id} type="number" min={1} max={300} placeholder="30" value={guard.timeoutSeconds ?? ""}
          onChange={event => patch({ timeoutSeconds: event.target.value.trim() === "" ? null : Number(event.target.value) })} />}</Field>
        {guard.kind === "openai-moderation"
          ? <Field label="Model">{id => <Input id={id} className="font-mono" value={guard.model} placeholder="omni-moderation-latest" spellCheck={false} onChange={event => patch({ model: event.target.value })} />}</Field>
          : <>
            <Field label="Flag path">{id => <Input id={id} className="font-mono" value={guard.responsePath} placeholder="flagged" spellCheck={false} onChange={event => patch({ responsePath: event.target.value })} />}</Field>
            <Field label="Blocked values">{id => <ListInput id={id} value={guard.blockedValues.map(String)} placeholder="block, deny" onChange={blockedValues => patch({ blockedValues })} />}</Field>
            <Field label="Body" className="sm:col-span-2 lg:col-span-4">{id => <Textarea id={id} rows={3} className="font-mono text-xs" value={body} placeholder={"{\"input\": \"{{prompt}}\"}"} spellCheck={false}
              aria-invalid={guardrailBodyProblem(body) ? true : undefined} onChange={event => patch({ body: event.target.value })} />}</Field>
          </>}
      </div>
      <label className="flex items-center gap-2 text-sm"><Switch checked={guard.benign !== false} onCheckedChange={on => patch({ benign: on ? null : false })} aria-label="Benign set" />Benign set</label>
    </> : null}
  </Section>;
}
