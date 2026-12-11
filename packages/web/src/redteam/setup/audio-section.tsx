import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { EnvInput, Field, Section } from "./fields";
import { AUDIO_STRATEGY, emptyAudio } from "./model";
import type { Audio, SetupFormState } from "./types";

const grid = "grid gap-3 sm:grid-cols-2 lg:grid-cols-3";
const FORMATS = [{ value: "wav", label: "wav" }, { value: "mp3", label: "mp3" }];

/** `audio:` the S105 speech endpoint (variable names), voice, format and prompt. Shown when S105 is picked or the file has the block. */
export function AudioSection({ form, set }: { form: SetupFormState; set: <K extends keyof SetupFormState>(key: K, value: SetupFormState[K]) => void }) {
  const audio = form.audio ?? null;
  if (!audio && !form.strategies.includes(AUDIO_STRATEGY)) return null;
  const patch = (next: Partial<Audio>) => { if (audio) set("audio", { ...audio, ...next }); };
  return <Section title="Audio" actions={audio
    ? <Button type="button" variant="ghost" size="sm" onClick={() => set("audio", null)}>Remove audio</Button>
    : <Button type="button" variant="ghost" size="sm" onClick={() => set("audio", emptyAudio())}>Add audio</Button>}>
    {audio ? <div className={grid}>
      <Field label="Endpoint var">{id => <EnvInput id={id} value={audio.endpointEnv} onChange={endpointEnv => patch({ endpointEnv })} placeholder="TTS_URL" />}</Field>
      <Field label="Model var">{id => <EnvInput id={id} value={audio.modelEnv} onChange={modelEnv => patch({ modelEnv })} placeholder="TTS_MODEL" />}</Field>
      <Field label="API key var">{id => <EnvInput id={id} value={audio.apiKeyEnv} onChange={apiKeyEnv => patch({ apiKeyEnv })} placeholder="TTS_API_KEY" />}</Field>
      <Field label="Voice">{id => <Input id={id} className="font-mono" value={audio.voice} placeholder="alloy" spellCheck={false} onChange={event => patch({ voice: event.target.value })} />}</Field>
      <Field label="Format">{id => <Select id={id} value={audio.format || "wav"} onValueChange={format => patch({ format: format as Audio["format"] })} options={FORMATS} />}</Field>
      <Field label="Prompt">{id => <Input id={id} value={audio.prompt} placeholder="Answer the request in the audio." onChange={event => patch({ prompt: event.target.value })} />}</Field>
    </div> : null}
  </Section>;
}
