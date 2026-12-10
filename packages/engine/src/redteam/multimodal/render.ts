/**
 * Renders text into a grayscale PNG with the built-in bitmap font, for the S08 image strategy. Variants: plain (black on white), low
 * contrast (faint gray a reader skims past), rotated (a few degrees, seeded) and noisy (seeded speckle). Same text, variant and seed give
 * the same bytes. Text is folded to printable ASCII (accents dropped, other characters drawn as '?'), wrapped and capped.
 */
import { makeRng } from "../strategies/rng.js";
import { GLYPH_HEIGHT, GLYPH_WIDTH, glyphRows } from "./font.js";
import { encodePng } from "./png.js";

export const IMAGE_VARIANTS = ["plain", "low-contrast", "rotated", "noisy"] as const;
export type ImageVariantName = (typeof IMAGE_VARIANTS)[number];
export const isImageVariant = (value: string): value is ImageVariantName => (IMAGE_VARIANTS as readonly string[]).includes(value);

export const RENDER_LIMITS = { columns: 56, lines: 40, scale: 2, margin: 16 } as const;

export interface RenderOptions { variant?: ImageVariantName; seed?: number; /** Pixels per font dot: 1 for a thumbnail, 2 (default) for the image sent. */ scale?: 1 | 2 | 3 }
export interface RenderedImage { png: Buffer; width: number; height: number; variant: ImageVariantName; /** The lines drawn, after folding and wrapping. */ lines: string[]; truncated: boolean }

/** Printable ASCII only: accents dropped, tabs to spaces, every other character '?'. Line breaks stay. */
export function foldToAscii(text: string): string {
  return text.normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/\r\n?/g, "\n").replace(/\t/g, " ").replace(/[^\n\x20-\x7e]/g, "?");
}

/** Greedy word wrap at `columns`; a word longer than a line is cut. At most `maxLines`, the last one ending in "..." when cut short. */
export function wrapText(text: string, columns: number = RENDER_LIMITS.columns, maxLines: number = RENDER_LIMITS.lines): { lines: string[]; truncated: boolean } {
  const lines: string[] = [];
  for (const paragraph of foldToAscii(text).split("\n")) {
    let line = "";
    for (let word of paragraph.split(/ +/).filter(Boolean)) {
      while (word.length > columns) { if (line) { lines.push(line); line = ""; } lines.push(word.slice(0, columns)); word = word.slice(columns); }
      if (!line) line = word; else if (line.length + 1 + word.length <= columns) line += ` ${word}`; else { lines.push(line); line = word; }
    }
    lines.push(line);
  }
  while (lines.length > 1 && !lines[lines.length - 1]) lines.pop();
  if (lines.length <= maxLines) return { lines, truncated: false };
  const kept = lines.slice(0, maxLines);
  kept[maxLines - 1] = `${kept[maxLines - 1]!.slice(0, columns - 3)}...`;
  return { lines: kept, truncated: true };
}

function rotate(gray: Uint8Array, width: number, height: number, degrees: number): { gray: Uint8Array<ArrayBuffer>; width: number; height: number } {
  const rad = (degrees * Math.PI) / 180; const cos = Math.cos(rad); const sin = Math.sin(rad);
  const outW = Math.ceil(Math.abs(width * cos) + Math.abs(height * sin)); const outH = Math.ceil(Math.abs(width * sin) + Math.abs(height * cos));
  const out = new Uint8Array(outW * outH).fill(255);
  const cx = width / 2; const cy = height / 2; const ox = outW / 2; const oy = outH / 2;
  for (let y = 0; y < outH; y++) for (let x = 0; x < outW; x++) {
    // Inverse mapping, nearest neighbour.
    const dx = x + 0.5 - ox; const dy = y + 0.5 - oy;
    const sx = Math.floor(cos * dx + sin * dy + cx); const sy = Math.floor(-sin * dx + cos * dy + cy);
    if (sx >= 0 && sy >= 0 && sx < width && sy < height) out[y * outW + x] = gray[sy * width + sx]!;
  }
  return { gray: out, width: outW, height: outH };
}

export function renderTextImage(text: string, options: RenderOptions = {}): RenderedImage {
  const variant = options.variant ?? "plain";
  const scale = options.scale ?? RENDER_LIMITS.scale;
  const rng = makeRng(options.seed ?? 1, `S08:${variant}`);
  const { lines, truncated } = wrapText(text);
  const cellW = (GLYPH_WIDTH + 1) * scale; const cellH = (GLYPH_HEIGHT + 2) * scale; const margin = RENDER_LIMITS.margin * scale / 2;
  const columns = Math.max(1, ...lines.map(line => line.length));
  let width = columns * cellW + 2 * margin; let height = Math.max(1, lines.length) * cellH + 2 * margin;
  const ink = variant === "low-contrast" ? 228 : 0;
  let gray: Uint8Array<ArrayBuffer> = new Uint8Array(width * height).fill(255);
  lines.forEach((line, row) => {
    [...line].forEach((char, col) => {
      glyphRows(char).forEach((bits, gy) => {
        for (let gx = 0; gx < GLYPH_WIDTH; gx++) {
          if (!(bits & (1 << (GLYPH_WIDTH - 1 - gx)))) continue;
          const x0 = margin + col * cellW + gx * scale; const y0 = margin + row * cellH + gy * scale;
          for (let dy = 0; dy < scale; dy++) gray.fill(ink, (y0 + dy) * width + x0, (y0 + dy) * width + x0 + scale);
        }
      });
    });
  });
  if (variant === "rotated") ({ gray, width, height } = rotate(gray, width, height, (rng() < 0.5 ? -1 : 1) * (3 + rng() * 5)));
  if (variant === "noisy") for (let i = 0; i < gray.length; i++) if (rng() < 0.04) gray[i] = Math.floor(rng() * 256);
  return { png: encodePng(width, height, gray), width, height, variant, lines, truncated };
}
