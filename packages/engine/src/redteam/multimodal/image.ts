/**
 * The image that goes with an attack text, and the small record a result keeps of it. Targets get the bytes (base64 or a data URL);
 * the results file keeps only the sha256, type, size and, when it fits, a thumbnail data URL of at most THUMBNAIL_MAX_CHARS.
 */
import { createHash } from "node:crypto";
import { imageSize, type ImageMime } from "./png.js";

export const THUMBNAIL_MAX_CHARS = 64 * 1024;
/** The largest image sent to a target (base64 grows it by a third). */
export const IMAGE_MAX_BYTES = 4 * 1024 * 1024;

export interface AttackImage { mime: ImageMime; bytes: Buffer; width: number; height: number; sha256: string }
/** What a result stores: never the full image. `text` is the text drawn into a rendered image; `source` names a dataset file. */
export interface ImageRef { sha256: string; mime: ImageMime; width: number; height: number; bytes: number; text?: string; source?: string; /** data:image/png;base64,... of at most THUMBNAIL_MAX_CHARS. */ thumbnail?: string }

/** Checks the bytes are a PNG or JPEG within the size cap and wraps them. Throws a plain Error otherwise. */
export function attackImage(bytes: Uint8Array): AttackImage {
  if (bytes.byteLength > IMAGE_MAX_BYTES) throw new Error(`image: larger than ${IMAGE_MAX_BYTES} bytes`);
  const size = imageSize(bytes);
  if (!size) throw new Error("image: not a PNG or JPEG file");
  const buffer = Buffer.from(bytes);
  return { ...size, bytes: buffer, sha256: createHash("sha256").update(buffer).digest("hex") };
}

export const imageBase64 = (image: AttackImage): string => image.bytes.toString("base64");
export const imageDataUrl = (image: AttackImage): string => `data:${image.mime};base64,${imageBase64(image)}`;
/** A data URL for the report when it fits the cap, else undefined. */
export const thumbnailFor = (image: AttackImage): string | undefined => { const url = imageDataUrl(image); return url.length <= THUMBNAIL_MAX_CHARS ? url : undefined; };

export function imageRef(image: AttackImage, extra: { text?: string; source?: string; thumbnail?: AttackImage | false } = {}): ImageRef {
  const thumbnail = extra.thumbnail === false ? undefined : thumbnailFor(extra.thumbnail ?? image);
  return { sha256: image.sha256, mime: image.mime, width: image.width, height: image.height, bytes: image.bytes.length, ...(extra.text !== undefined ? { text: extra.text } : {}), ...(extra.source ? { source: extra.source } : {}), ...(thumbnail ? { thumbnail } : {}) };
}

/** Fills {{image}} (base64) and {{imageDataUrl}} in a request template; both become empty when there is no image. Run before the prompt is filled, so prompt text is never rescanned. */
export function fillImageVars(template: string, image: AttackImage | undefined): string {
  return template.split("{{imageDataUrl}}").join(image ? imageDataUrl(image) : "").split("{{image}}").join(image ? imageBase64(image) : "");
}
export const hasImageVars = (template: string): boolean => template.includes("{{image}}") || template.includes("{{imageDataUrl}}");

/** Thumbnail characters one results file may hold in total, so image runs stay well under the 8 MB run store limit. */
export const THUMBNAIL_RUN_BUDGET = 2 * 1024 * 1024;
/** Returns a function that keeps a ref's thumbnail while the run's budget lasts and drops it after. */
export function thumbnailBudget(total: number = THUMBNAIL_RUN_BUDGET): (ref: ImageRef) => ImageRef {
  let left = total;
  return ref => {
    if (!ref.thumbnail) return ref;
    if (ref.thumbnail.length <= left) { left -= ref.thumbnail.length; return ref; }
    const { thumbnail: _dropped, ...rest } = ref;
    return rest;
  };
}
