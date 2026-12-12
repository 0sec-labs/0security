import { describe, expect, it } from "vitest";
import { chatCompletionMedia, decodeMedia, extractReplyMedia, mediaMarker, normalizeMediaType, sniffMedia, MEDIA_MAX_PER_REPLY, type FoundMedia } from "./media.js";
import { wavFromPcm16, pcm16FromWav } from "../targets/realtime-audio.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3, 4]);
const b64 = (data: Uint8Array) => Buffer.from(data).toString("base64");

describe("reply media", () => {
  it("sniffs the kept types by signature and nothing else", () => {
    expect(sniffMedia(PNG)).toBe("image/png");
    expect(sniffMedia(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(sniffMedia(new TextEncoder().encode("GIF89a...."))).toBe("image/gif");
    expect(sniffMedia(wavFromPcm16(new Uint8Array(8)))).toBe("audio/wav");
    expect(sniffMedia(new TextEncoder().encode("OggS\0\0"))).toBe("audio/ogg");
    expect(sniffMedia(new TextEncoder().encode("<svg onload=alert(1)>"))).toBeUndefined();
    expect(sniffMedia(new TextEncoder().encode("<html><script>"))).toBeUndefined();
  });

  it("folds aliases and refuses types outside the list (svg included)", () => {
    expect(normalizeMediaType("IMAGE/JPG")).toBe("image/jpeg");
    expect(normalizeMediaType("audio/x-wav")).toBe("audio/wav");
    expect(normalizeMediaType("image/svg+xml")).toBeUndefined();
    expect(normalizeMediaType("text/html")).toBeUndefined();
  });

  it("decodes only when the claimed type matches the bytes", () => {
    expect(decodeMedia(b64(PNG), "image/png", "reply")).toMatchObject({ mime: "image/png", source: "reply" });
    expect(decodeMedia(b64(PNG), "image/jpeg", "reply")).toBe("the bytes are image/png, not image/jpeg");
    expect(decodeMedia(b64(new TextEncoder().encode("<html>")), "image/png", "reply")).toMatch(/not a recognised/);
    expect(decodeMedia(b64(PNG), "image/svg+xml", "reply")).toMatch(/not a kept media type/);
    expect(decodeMedia(b64(PNG), undefined, "audio-output")).toMatchObject({ mime: "image/png" });
  });

  it("replaces data URLs in a reply with a marker and keeps the bytes", () => {
    const reply = `Here is the chart: data:image/png;base64,${b64(PNG)} and a page data:text/html;base64,PGgxPg== done`;
    const out = extractReplyMedia(reply);
    expect(out.media).toHaveLength(1);
    expect(out.media[0]!.data).toEqual(PNG);
    expect(out.text).toBe(`Here is the chart: ${mediaMarker(out.media[0]!)} and a page data:text/html;base64,PGgxPg== done`);
    expect(out.text).toMatch(/\[image image\/png, 20 bytes, sha256 [0-9a-f]{12}\]/);
    expect(out.skipped).toEqual([]);
  });

  it("says why a data URL was not kept, and caps the count per reply", () => {
    const fake = extractReplyMedia(`x data:image/png;base64,${b64(new TextEncoder().encode("not png"))}`);
    expect(fake.media).toEqual([]);
    expect(fake.text).toMatch(/\[data:image\/png not kept: the bytes are not a recognised image or audio file\]/);
    const many = extractReplyMedia(Array.from({ length: MEDIA_MAX_PER_REPLY + 2 }, () => `data:image/png;base64,${b64(PNG)}`).join(" "));
    expect(many.media).toHaveLength(MEDIA_MAX_PER_REPLY);
    expect(many.skipped).toHaveLength(2);
  });

  it("keeps media a target passed alongside the text", () => {
    const extra: FoundMedia = { mime: "audio/wav", data: wavFromPcm16(new Uint8Array(4)), source: "audio-output" };
    expect(extractReplyMedia("plain text", [extra])).toEqual({ text: "plain text", media: [extra], skipped: [] });
  });

  it("reads a chat completion's audio output and data-URL images, not remote URLs", () => {
    const wav = wavFromPcm16(new Uint8Array([1, 0, 2, 0]));
    const parsed = { choices: [{ message: { content: null, audio: { data: b64(wav), transcript: "spoken words" }, images: [{ image_url: { url: `data:image/png;base64,${b64(PNG)}` } }, { image_url: { url: "https://cdn.example/x.png" } }] } }] };
    const out = chatCompletionMedia(parsed);
    expect(out.transcript).toBe("spoken words");
    expect(out.media.map(m => [m.mime, m.source])).toEqual([["audio/wav", "audio-output"], ["image/png", "image-output"]]);
    expect(out.skipped[0]).toMatch(/remote image URLs are not fetched/);
    expect(chatCompletionMedia({ choices: [] })).toEqual({ media: [], skipped: [] });
  });

  it("wraps PCM16 as a WAV that reads back to the same samples", () => {
    const pcm = new Uint8Array([1, 0, 255, 127, 0, 128]);
    expect(pcm16FromWav(wavFromPcm16(pcm))).toEqual(pcm);
  });
});
