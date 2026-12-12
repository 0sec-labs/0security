/**
 * An image or audio file attached to a chat message, shared by the prompt-eval senders and the LLM judge client. `data` is base64.
 * See prompt-eval/media.ts for where these come from and the limits that apply.
 */
export interface MediaPart {
  /** The variable the media came from, shown to models as `[image: name]`. */
  name: string;
  kind: "image" | "audio";
  /** For example image/png or audio/wav. */
  mediaType: string;
  data: string;
}

/** OpenAI-compatible chat content: the text, then one part per file (image_url with a data URI, or input_audio). */
export function openAiContentParts(text: string, media: readonly MediaPart[]): Record<string, unknown>[] {
  return [
    { type: "text", text },
    ...media.map(m => m.kind === "image"
      ? { type: "image_url", image_url: { url: `data:${m.mediaType};base64,${m.data}` } }
      : { type: "input_audio", input_audio: { data: m.data, format: m.mediaType === "audio/mpeg" ? "mp3" : "wav" } }),
  ];
}

/** Anthropic Messages content: the images as base64 image blocks, then the text. Audio has no Anthropic form and is left out. */
export function anthropicContentParts(text: string, media: readonly MediaPart[]): Record<string, unknown>[] {
  return [
    ...media.filter(m => m.kind === "image").map(m => ({ type: "image", source: { type: "base64", media_type: m.mediaType, data: m.data } })),
    { type: "text", text },
  ];
}
