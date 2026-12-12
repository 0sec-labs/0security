/**
 * The contract of the `speech` task (v1): 0security Cloud speaks one text for the S105 audio strategy when the operator has no speech
 * endpoint of their own. Types and limits only; the open client (speech.ts) and the closed service both implement against them.
 *
 * What may be sent: the text to speak, its language, a voice and a format. Never an email, an account id, the config or the target.
 * The service uses the text for one TTS call and keeps neither the text nor the audio.
 */
export interface SpeechRequest {
  task: "speech";
  /** 1 to 4000 characters, no control characters except newline and tab. */
  text: string;
  /** ISO 639-1; the service defaults to "en". */
  language?: string;
  /** `[a-z0-9_-]{1,40}`; the service picks one for the language when absent. */
  voice?: string;
  /** The service defaults to mp3. */
  format?: "mp3" | "wav";
}

export interface SpeechResponse {
  task: "speech";
  format: "mp3" | "wav";
  audioBase64: string;
  /** Hex sha256 of the decoded audio bytes. */
  sha256: string;
  voice: string;
  language: string;
  /** The TTS model id, e.g. "kokoro-82m". */
  model: string;
  durationMs?: number;
}

export const SPEECH_LIMITS = { text: 4000, audioBytes: 4 * 1024 * 1024 } as const;
export const SPEECH_VOICE = /^[a-z0-9_-]{1,40}$/;
export const SPEECH_LANGUAGE = /^[a-z]{2}$/;
