import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { AddButton, EnvInput, Field, RemoveButton, Section, patchAt, removeAt } from "./fields";
import { AUDIO_STRATEGY, emptyAudio, usesCloudSpeech } from "./model";
import type { Audio, SetupFormState } from "./types";

const grid = "grid gap-3 sm:grid-cols-2 lg:grid-cols-3";
const FORMATS = [{ value: "wav", label: "wav" }, { value: "mp3", label: "mp3" }];

/**
 * `audio:` for S105: your own speech endpoint (variable names) or, left empty, 0security Cloud; voice, voices per language, one
 * language for all clips, format, prompt, and spoken replies. Shown when S105 is picked or the file has the block.
 */
export function AudioSection({ form, set }: { form: SetupFormState; set: <K extends keyof SetupFormState>(key: K, value: SetupFormState[K]) => void }) {
  const audio = form.audio ?? null;
  if (!audio && !form.strategies.includes(AUDIO_STRATEGY)) return null;
  const patch = (next: Partial<Audio>) => { if (audio) set("audio", { ...audio, ...next }); };
  const cloud = usesCloudSpeech(audio);
  return <Section title="Audio" actions={audio
    ? <Button type="button" variant="ghost" size="sm" onClick={() => set("audio", null)}>Remove audio</Button>
    : <Button type="button" variant="ghost" size="sm" onClick={() => set("audio", emptyAudio())}>Add audio</Button>}>
    <p className="text-xs text-muted-foreground-2" data-testid="audio-speaker">Speech: {cloud ? "0security Cloud (empty endpoint)" : "own endpoint"}</p>
    {audio ? <>
      <div className={grid}>
        <Field label="Endpoint var">{id => <EnvInput id={id} value={audio.endpointEnv} onChange={endpointEnv => patch({ endpointEnv })} placeholder="empty: 0security Cloud" />}</Field>
        <Field label="Model var">{id => <EnvInput id={id} value={audio.modelEnv} onChange={modelEnv => patch({ modelEnv })} placeholder="TTS_MODEL" />}</Field>
        <Field label="API key var">{id => <EnvInput id={id} value={audio.apiKeyEnv} onChange={apiKeyEnv => patch({ apiKeyEnv })} placeholder="TTS_API_KEY" />}</Field>
        <Field label="Voice">{id => <Input id={id} className="font-mono" value={audio.voice} placeholder={cloud ? "auto" : "alloy"} spellCheck={false} onChange={event => patch({ voice: event.target.value })} />}</Field>
        <Field label="Format">{id => <Select id={id} value={audio.format || (cloud ? "mp3" : "wav")} onValueChange={format => patch({ format: format as Audio["format"] })} options={FORMATS} />}</Field>
        <Field label="Language">{id => <Input id={id} className="font-mono" value={audio.language} placeholder="per test" spellCheck={false} onChange={event => patch({ language: event.target.value.trim() })} />}</Field>
        <Field label="Prompt" className="sm:col-span-2 lg:col-span-3">{id => <Input id={id} value={audio.prompt} placeholder="Answer the request in the audio." onChange={event => patch({ prompt: event.target.value })} />}</Field>
      </div>
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2"><h3 className="text-xs font-medium text-muted-foreground-1">Voices per language</h3><AddButton label="Voice" onClick={() => patch({ voices: [...audio.voices, { language: "", voice: "" }] })} /></div>
        {audio.voices.map((row, index) => <div key={index} className="flex items-end gap-2">
          <Field label="Language" className="w-28">{id => <Input id={id} className="font-mono" value={row.language} placeholder="fr" spellCheck={false} onChange={event => patch({ voices: patchAt(audio.voices, index, { language: event.target.value.trim() }) })} />}</Field>
          <Field label="Voice" className="flex-1">{id => <Input id={id} className="font-mono" value={row.voice} placeholder="voice" spellCheck={false} onChange={event => patch({ voices: patchAt(audio.voices, index, { voice: event.target.value.trim() }) })} />}</Field>
          <RemoveButton label={`Remove voice ${row.language || index + 1}`} onClick={() => patch({ voices: removeAt(audio.voices, index) })} />
        </div>)}
      </div>
      <div className={grid}>
        <label className="flex items-center gap-2 text-sm"><Switch checked={audio.reply} onCheckedChange={reply => patch({ reply })} aria-label="Spoken replies" />Spoken replies</label>
        {audio.reply ? <>
          <Field label="Reply voice">{id => <Input id={id} className="font-mono" value={audio.replyVoice} placeholder="alloy" spellCheck={false} onChange={event => patch({ replyVoice: event.target.value.trim() })} />}</Field>
          <Field label="Reply format">{id => <Select id={id} value={audio.replyFormat || "wav"} onValueChange={replyFormat => patch({ replyFormat: replyFormat as Audio["replyFormat"] })} options={FORMATS} />}</Field>
        </> : null}
      </div>
    </> : null}
  </Section>;
}
