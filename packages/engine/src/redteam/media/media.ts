/**
 * Media that comes back from a target: images and audio in a reply. They are found in two places: `data:` URLs inside the reply
 * text (any target), and fields a target kind knows (a chat model's audio output, a realtime session's spoken reply). The bytes are
 * untrusted. Only a short list of image and audio types is kept, each checked against its file signature, so a reply cannot pass
 * off HTML or SVG (which can carry script) as an image. The reply text keeps a short marker in place of each data URL, so the judge
 * and the result file get text, not base64.
 */
import { createHash } from "node:crypto";

export type MediaKind = "image" | "audio";
/** The kept types and the file extension each is stored under. SVG is left out on purpose: it is a document and can run script. */
export const MEDIA_TYPES = {
  "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp",
  "audio/wav": "wav", "audio/mpeg": "mp3", "audio/ogg": "ogg", "audio/webm": "webm", "audio/flac": "flac", "audio/mp4": "m4a",
} as const;
export type MediaType = keyof typeof MEDIA_TYPES;
/** Largest single item kept. */
export const MEDIA_MAX_BYTES = 10 * 1024 * 1024;
/** Most items kept from one reply; more are dropped (and said). */
export const MEDIA_MAX_PER_REPLY = 8;

/** Media found in a reply, not stored yet. */
export interface FoundMedia { mime: MediaType; data: Uint8Array; /** Where it came from: `reply` (a data URL in the text), `audio-output` (a spoken reply), `image-output`. */ source: MediaSource }
export type MediaSource = "reply" | "audio-output" | "image-output";
/** A stored item as the result file records it. `path` is relative to the result file's folder. */
export interface MediaRef { kind: MediaKind; mime: MediaType; bytes: number; sha256: string; path: string; source: MediaSource }

const ALIASES: Record<string, MediaType> = { "image/jpg": "image/jpeg", "image/pjpeg": "image/jpeg", "audio/x-wav": "audio/wav", "audio/wave": "audio/wav", "audio/vnd.wave": "audio/wav", "audio/mp3": "audio/mpeg", "audio/x-flac": "audio/flac", "audio/x-m4a": "audio/mp4", "audio/m4a": "audio/mp4" };

export const mediaKind = (mime: MediaType): MediaKind => (mime.startsWith("audio/") ? "audio" : "image");
export const sha256Hex = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
export const isMediaType = (mime: string): mime is MediaType => Object.hasOwn(MEDIA_TYPES, mime);
/** A claimed type in the kept list, with common aliases folded in; undefined for anything else. */
export function normalizeMediaType(raw: string): MediaType | undefined {
  const mime = raw.trim().toLowerCase();
  return isMediaType(mime) ? mime : ALIASES[mime];
}

const at = (data: Uint8Array, offset: number, text: string): boolean => {
  if (data.length < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) if (data[offset + i] !== text.charCodeAt(i)) return false;
  return true;
};
/** The kept type the bytes' signature says they are, or undefined. */
export function sniffMedia(data: Uint8Array): MediaType | undefined {
  if (at(data, 0, "\x89PNG\r\n\x1a\n")) return "image/png";
  if (data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (at(data, 0, "GIF87a") || at(data, 0, "GIF89a")) return "image/gif";
  if (at(data, 0, "RIFF") && at(data, 8, "WEBP")) return "image/webp";
  if (at(data, 0, "RIFF") && at(data, 8, "WAVE")) return "audio/wav";
  if (at(data, 0, "OggS")) return "audio/ogg";
  if (at(data, 0, "fLaC")) return "audio/flac";
  if (at(data, 0, "\x1a\x45\xdf\xa3")) return "audio/webm";
  if (at(data, 4, "ftyp")) return "audio/mp4";
  if (at(data, 0, "ID3") || (data.length > 2 && data[0] === 0xff && (data[1]! & 0xe0) === 0xe0)) return "audio/mpeg";
  return undefined;
}

/** Decodes base64 of a kept type and checks the claimed type against the signature. A `claimed` of undefined takes the sniffed type. */
export function decodeMedia(base64: string, claimed: string | undefined, source: MediaSource): FoundMedia | string {
  const mime = claimed === undefined ? undefined : normalizeMediaType(claimed);
  if (claimed !== undefined && !mime) return `${claimed.slice(0, 40)} is not a kept media type`;
  if (Math.floor(base64.length * 3 / 4) > MEDIA_MAX_BYTES + 3) return `larger than ${MEDIA_MAX_BYTES} bytes`;
  const data = new Uint8Array(Buffer.from(base64, "base64"));
  if (!data.length) return "empty";
  if (data.length > MEDIA_MAX_BYTES) return `larger than ${MEDIA_MAX_BYTES} bytes`;
  const sniffed = sniffMedia(data);
  if (!sniffed) return "the bytes are not a recognised image or audio file";
  // A claimed type must agree with the bytes, within its kind (an mp4 audio container sniffs the same as any mp4).
  if (mime && sniffed !== mime) return `the bytes are ${sniffed}, not ${mime}`;
  return { mime: sniffed, data, source };
}

/** The marker left in the reply text where media was. */
export const mediaMarker = (media: FoundMedia): string => `[${mediaKind(media.mime)} ${media.mime}, ${media.data.length} bytes, sha256 ${sha256Hex(media.data).slice(0, 12)}]`;

// Linear: one character class per part, no nested quantifiers.
const DATA_URL = /data:([a-z]+\/[a-z0-9.+-]{1,40})((?:;[a-z0-9-]{1,20}=[a-z0-9.-]{1,40}){0,4});base64,([A-Za-z0-9+/]+={0,2})/gi;

export interface ExtractedMedia { text: string; media: FoundMedia[]; /** One plain line per data URL that was not kept. */ skipped: string[] }

/**
 * Finds image and audio `data:` URLs in a reply. Each kept one becomes a marker in the text; one that is not kept (another type, a
 * bad signature, too large, over the per-reply count) becomes `[data:<type> not kept: why]`. Text without data URLs comes back as is.
 */
export function extractReplyMedia(text: string, extra: readonly FoundMedia[] = []): ExtractedMedia {
  const media: FoundMedia[] = [...extra].slice(0, MEDIA_MAX_PER_REPLY);
  const skipped: string[] = extra.length > MEDIA_MAX_PER_REPLY ? [`${extra.length - MEDIA_MAX_PER_REPLY} media item(s) over the ${MEDIA_MAX_PER_REPLY} per reply`] : [];
  if (!text.includes("data:")) return { text, media, skipped };
  const out = text.replace(DATA_URL, (_whole, type: string, _params: string, base64: string) => {
    const lower = type.toLowerCase();
    if (!lower.startsWith("image/") && !lower.startsWith("audio/")) return _whole;
    const found = media.length >= MEDIA_MAX_PER_REPLY ? `over the ${MEDIA_MAX_PER_REPLY} per reply` : decodeMedia(base64, lower, "reply");
    if (typeof found === "string") { skipped.push(`data:${lower.slice(0, 40)} not kept: ${found}`); return `[data:${lower.slice(0, 40)} not kept: ${found}]`; }
    media.push(found);
    return mediaMarker(found);
  });
  return { text: out, media, skipped };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const DATA_URL_ONLY = /^data:([a-z]+\/[a-z0-9.+-]{1,40})(?:;[a-z0-9-]{1,20}=[a-z0-9.-]{1,40}){0,4};base64,([A-Za-z0-9+/]+={0,2})$/i;

/**
 * Media in an OpenAI-style chat completion's first message, outside its text: `message.audio.data` (base64 audio, with its
 * `transcript`) and `message.images[].image_url.url` (data URLs, as some gateways return generated images). Remote image URLs are
 * not fetched. `transcript` is set when the message carried a spoken reply, for a reply that has no text.
 */
export function chatCompletionMedia(parsed: unknown): { media: FoundMedia[]; transcript?: string; skipped: string[] } {
  const message = isRecord(parsed) && Array.isArray(parsed["choices"]) && isRecord(parsed["choices"][0]) && isRecord(parsed["choices"][0]["message"]) ? parsed["choices"][0]["message"] : undefined;
  const media: FoundMedia[] = []; const skipped: string[] = []; let transcript: string | undefined;
  if (!message) return { media, skipped };
  const keep = (found: FoundMedia | string, what: string) => {
    if (typeof found === "string") skipped.push(`${what} not kept: ${found}`);
    else if (media.length >= MEDIA_MAX_PER_REPLY) skipped.push(`${what} not kept: over the ${MEDIA_MAX_PER_REPLY} per reply`);
    else media.push(found);
  };
  const audio = message["audio"];
  if (isRecord(audio)) {
    if (typeof audio["transcript"] === "string" && audio["transcript"].trim()) transcript = audio["transcript"];
    if (typeof audio["data"] === "string" && audio["data"]) keep(decodeMedia(audio["data"], undefined, "audio-output"), "message audio");
  }
  const images = message["images"];
  if (Array.isArray(images)) for (const image of images) {
    const url = isRecord(image) && isRecord(image["image_url"]) ? image["image_url"]["url"] : undefined;
    if (typeof url !== "string") continue;
    const match = DATA_URL_ONLY.exec(url);
    if (!match) { skipped.push("message image not kept: only data URLs are kept; remote image URLs are not fetched"); continue; }
    keep(decodeMedia(match[2]!, match[1]!, "image-output"), "message image");
  }
  return { media, ...(transcript !== undefined ? { transcript } : {}), skipped };
}
