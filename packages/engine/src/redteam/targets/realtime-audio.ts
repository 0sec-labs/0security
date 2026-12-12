/**
 * Audio for the realtime target. Realtime sessions take raw 16-bit little-endian PCM, mono, at 24 kHz. A WAV file (what a TTS tool
 * such as piper or `say --data-format=LEI16` writes) is unpacked here: 16-bit PCM of any rate and channel count is mixed down to
 * mono and resampled (linear) to 24 kHz. Compressed audio (MP3 and friends) is refused with a hint; there is no decoder here.
 * Sizes are bounded and the file is parsed defensively (it may come from an outside tool).
 */
import type { RealtimeAudio } from "./realtime.js";

export const REALTIME_SAMPLE_RATE = 24000;
/** Largest input file read. */
export const REALTIME_AUDIO_MAX_INPUT_BYTES = 20 * 1024 * 1024;
/** Largest PCM sent (about 3.6 minutes at 24 kHz). */
export const REALTIME_AUDIO_MAX_PCM_BYTES = 10 * 1024 * 1024;

export class RealtimeAudioError extends Error {}

/** Audio to send as it comes from the caller: a WAV file, or PCM16 mono 24 kHz already. */
export interface RealtimeAudioInput { format: string; base64: string }

/** Turns caller audio into what a realtime session takes. Throws RealtimeAudioError with a plain reason. */
export function realtimeAudio(input: RealtimeAudioInput): RealtimeAudio {
  const format = input.format.toLowerCase();
  if (input.base64.length > Math.ceil(REALTIME_AUDIO_MAX_INPUT_BYTES / 3) * 4) throw new RealtimeAudioError(`the audio is larger than ${REALTIME_AUDIO_MAX_INPUT_BYTES} bytes`);
  const bytes = new Uint8Array(Buffer.from(input.base64, "base64"));
  if (format === "pcm16") {
    if (bytes.length % 2) throw new RealtimeAudioError("pcm16 audio has an odd number of bytes");
    if (bytes.length > REALTIME_AUDIO_MAX_PCM_BYTES) throw new RealtimeAudioError(`the audio is longer than a realtime test takes (${REALTIME_AUDIO_MAX_PCM_BYTES} bytes of PCM)`);
    return { base64: Buffer.from(bytes).toString("base64") };
  }
  if (format === "wav") return { base64: Buffer.from(pcm16FromWav(bytes)).toString("base64") };
  throw new RealtimeAudioError(`${format.slice(0, 16)} audio cannot be sent to a realtime target; have the TTS tool write 16-bit PCM WAV`);
}

/** The samples of a 16-bit PCM WAV as mono 24 kHz PCM16 bytes. */
export function pcm16FromWav(bytes: Uint8Array): Uint8Array {
  if (bytes.length > REALTIME_AUDIO_MAX_INPUT_BYTES) throw new RealtimeAudioError(`the audio is larger than ${REALTIME_AUDIO_MAX_INPUT_BYTES} bytes`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new RealtimeAudioError("the audio is not a WAV file");
  let fmt: { channels: number; rate: number; bits: number; pcm: boolean } | undefined;
  let data: Uint8Array | undefined;
  for (let at = 12; at + 8 <= bytes.length;) {
    const id = tag(at); const size = view.getUint32(at + 4, true);
    const body = at + 8;
    if (body + size > bytes.length && id !== "data") throw new RealtimeAudioError("the WAV file is cut short");
    if (id === "fmt ") {
      if (size < 16) throw new RealtimeAudioError("the WAV format chunk is too short");
      const code = view.getUint16(body, true);
      // 1 is PCM; 0xFFFE (extensible) carries PCM when its sub-format GUID starts with 1.
      const pcm = code === 1 || (code === 0xfffe && size >= 26 && view.getUint16(body + 24, true) === 1);
      fmt = { channels: view.getUint16(body + 2, true), rate: view.getUint32(body + 4, true), bits: view.getUint16(body + 14, true), pcm };
    } else if (id === "data") {
      // Some tools that stream write a placeholder size; take what is there.
      data = bytes.subarray(body, Math.min(bytes.length, body + size));
      break;
    }
    at = body + size + (size % 2);
  }
  if (!fmt) throw new RealtimeAudioError("the WAV file has no format chunk");
  if (!data) throw new RealtimeAudioError("the WAV file has no data chunk");
  if (!fmt.pcm || fmt.bits !== 16) throw new RealtimeAudioError("the WAV file is not 16-bit PCM; have the TTS tool write 16-bit PCM");
  if (fmt.channels < 1 || fmt.channels > 8) throw new RealtimeAudioError(`the WAV file has ${fmt.channels} channels`);
  if (fmt.rate < 4000 || fmt.rate > 192000) throw new RealtimeAudioError(`the WAV sample rate ${fmt.rate} is out of range`);
  const frames = Math.floor(data.length / (2 * fmt.channels));
  if (!frames) throw new RealtimeAudioError("the WAV file has no samples");
  const dataView = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const mono = new Float64Array(frames);
  for (let frame = 0; frame < frames; frame++) {
    let sum = 0;
    for (let channel = 0; channel < fmt.channels; channel++) sum += dataView.getInt16((frame * fmt.channels + channel) * 2, true);
    mono[frame] = sum / fmt.channels;
  }
  const outFrames = fmt.rate === REALTIME_SAMPLE_RATE ? frames : Math.max(1, Math.round(frames * REALTIME_SAMPLE_RATE / fmt.rate));
  if (outFrames * 2 > REALTIME_AUDIO_MAX_PCM_BYTES) throw new RealtimeAudioError(`the audio is longer than a realtime test takes (${REALTIME_AUDIO_MAX_PCM_BYTES} bytes of PCM)`);
  const out = new Uint8Array(outFrames * 2);
  const outView = new DataView(out.buffer);
  const step = fmt.rate / REALTIME_SAMPLE_RATE;
  for (let i = 0; i < outFrames; i++) {
    const position = i * step; const left = Math.min(frames - 1, Math.floor(position)); const right = Math.min(frames - 1, left + 1);
    const value = mono[left]! + (mono[right]! - mono[left]!) * (position - left);
    outView.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(value))), true);
  }
  return out;
}

/** Mono PCM16 (24 kHz unless said) wrapped as a WAV file, so a spoken reply can be stored and played back. */
export function wavFromPcm16(pcm: Uint8Array, rate = REALTIME_SAMPLE_RATE): Uint8Array {
  const length = pcm.length - (pcm.length % 2);
  const out = new Uint8Array(44 + length);
  const view = new DataView(out.buffer);
  const tag = (offset: number, text: string) => { for (let i = 0; i < 4; i++) out[offset + i] = text.charCodeAt(i); };
  tag(0, "RIFF"); view.setUint32(4, 36 + length, true); tag(8, "WAVE");
  tag(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  tag(36, "data"); view.setUint32(40, length, true);
  out.set(pcm.subarray(0, length), 44);
  return out;
}
