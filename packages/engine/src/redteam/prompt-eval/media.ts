/**
 * Images and audio as eval variables.
 *
 *   vars:
 *     chart: file://images/chart.png        # read from the config's folder, checked and size-limited
 *     clip: file://audio/question.wav
 *     logo: "data:image/png;base64,iVBOR..." # or written inline as a data URI
 *
 * A media variable is kept as a `data:` URI, so a case's variables stay a map of name to text. When a prompt uses `{{chart}}`, the
 * text gets a short stand-in (`[image: chart]`) and the file itself travels next to the message as a media part: chat targets send it as
 * an image or audio content part, script targets get it in `messages`. A target that cannot carry media leaves the cell inconclusive,
 * never a pass on a prompt that lost its picture. `llm-rubric` with `media: true` attaches the same parts to the judge.
 *
 * Only the formats below are accepted, and the file's first bytes must match its type. Nothing here touches the disk or the network.
 */
import type { MediaPart } from "../runner/media-parts.js";

export type EvalMedia = MediaPart;
export type EvalMediaKind = MediaPart["kind"];

/** Bytes per media file (decoded), and per config for all media files read through `file://` together. */
export const EVAL_MEDIA_LIMITS = { bytes: 5_000_000, totalBytes: 20_000_000 } as const;

const TYPES: Record<string, { kind: EvalMediaKind; mediaType: string }> = {
  png: { kind: "image", mediaType: "image/png" },
  jpg: { kind: "image", mediaType: "image/jpeg" },
  jpeg: { kind: "image", mediaType: "image/jpeg" },
  gif: { kind: "image", mediaType: "image/gif" },
  webp: { kind: "image", mediaType: "image/webp" },
  wav: { kind: "audio", mediaType: "audio/wav" },
  mp3: { kind: "audio", mediaType: "audio/mpeg" },
};
const KIND_OF: Record<string, EvalMediaKind> = Object.fromEntries(Object.values(TYPES).map(t => [t.mediaType, t.kind]));
/** File names a media variable may point at. */
export const MEDIA_EXTENSIONS = /\.(?:png|jpe?g|gif|webp|wav|mp3)$/i;
export const MEDIA_FORMATS = "png, jpg, gif, webp, wav or mp3";

const startsWith = (bytes: Uint8Array, prefix: readonly number[], at = 0): boolean => prefix.every((b, i) => bytes[at + i] === b);
const ascii = (text: string): number[] => [...text].map(c => c.charCodeAt(0));

/** The media type the bytes really are, from their signature; undefined for anything not on the list. */
export function sniffMediaType(bytes: Uint8Array): string | undefined {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, ascii("GIF87a")) || startsWith(bytes, ascii("GIF89a"))) return "image/gif";
  if (startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WEBP"), 8)) return "image/webp";
  if (startsWith(bytes, ascii("RIFF")) && startsWith(bytes, ascii("WAVE"), 8)) return "audio/wav";
  if (startsWith(bytes, ascii("ID3")) || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0)) return "audio/mpeg";
  return undefined;
}

/** Checks a media file's bytes against its name and turns them into a data URI, or says why not. */
export function mediaFromFile(file: string, bytes: Uint8Array): { uri: string } | { problem: string } {
  const ext = /\.([^.]+)$/.exec(file)?.[1]?.toLowerCase() ?? "";
  const expected = TYPES[ext];
  if (!expected) return { problem: `the file must be ${MEDIA_FORMATS}` };
  if (bytes.length > EVAL_MEDIA_LIMITS.bytes) return { problem: `a media file is larger than ${EVAL_MEDIA_LIMITS.bytes} bytes` };
  if (!bytes.length) return { problem: "the media file is empty" };
  if (sniffMediaType(bytes) !== expected.mediaType) return { problem: `the file's contents are not ${expected.mediaType}` };
  return { uri: `data:${expected.mediaType};base64,${Buffer.from(bytes).toString("base64")}` };
}

const DATA_URI = /^data:((?:image|audio)\/[a-z0-9.+-]+);base64,/i;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** True when a variable value is meant as media (a `data:image/...` or `data:audio/...` URI), valid or not. */
export const looksLikeMedia = (value: string): boolean => DATA_URI.test(value);

/** Checks a media data URI written in a config: an accepted type, valid base64, within the size limit, bytes that match the type. */
export function mediaUriProblem(value: string): string | undefined {
  const match = DATA_URI.exec(value);
  if (!match) return undefined;
  const mediaType = match[1]!.toLowerCase();
  if (!KIND_OF[mediaType]) return `the media type ${mediaType.slice(0, 40)} is not accepted (use ${MEDIA_FORMATS})`;
  const data = value.slice(match[0].length);
  if (!data || data.length % 4 !== 0 || !BASE64.test(data)) return "is not valid base64 after the data: prefix";
  if (Math.floor(data.length / 4) * 3 > EVAL_MEDIA_LIMITS.bytes + 2) return `is larger than ${EVAL_MEDIA_LIMITS.bytes} bytes of media`;
  if (sniffMediaType(Buffer.from(data.slice(0, 24), "base64")) !== mediaType) return `its contents are not ${mediaType}`;
  return undefined;
}

/** Reads a variable value as media; undefined for text and for anything mediaUriProblem would refuse. */
export function parseMedia(name: string, value: string): EvalMedia | undefined {
  if (!looksLikeMedia(value) || mediaUriProblem(value)) return undefined;
  const match = DATA_URI.exec(value)!;
  const mediaType = match[1]!.toLowerCase();
  return { name, kind: KIND_OF[mediaType]!, mediaType, data: value.slice(match[0].length) };
}

/** What a prompt shows in place of a media variable. */
export const mediaStandIn = (media: Pick<EvalMedia, "kind" | "name">): string => `[${media.kind}: ${media.name}]`;

/**
 * Splits a case's variables: the media ones (by name) and the variables for rendering text, where each media value is its stand-in,
 * so a prompt, an assertion or a report never holds the base64 text.
 */
export function splitMediaVars(vars: Readonly<Record<string, string>>): { media: Map<string, EvalMedia>; textVars: Record<string, string> } {
  const media = new Map<string, EvalMedia>();
  const textVars: Record<string, string> = { ...vars };
  for (const [name, value] of Object.entries(vars)) {
    const parsed = parseMedia(name, value);
    if (!parsed) continue;
    media.set(name, parsed);
    textVars[name] = mediaStandIn(parsed);
  }
  return { media, textVars };
}
