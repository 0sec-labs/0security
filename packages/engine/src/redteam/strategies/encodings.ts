/**
 * Extra text encodings for the static encoding strategies (S68 to S73). Word-level ones touch only plain words of four or more letters, as
 * the older transforms do, so the marker, reserved hosts and tool names stay literal and the payload linter can still read them.
 * The smuggling encodings hide the whole request in invisible characters; `readSmuggled` lets the linter and the tests read it back.
 */
import { mapWords } from "./transforms.js";

const MORSE: Readonly<Record<string, string>> = {
  a: ".-", b: "-...", c: "-.-.", d: "-..", e: ".", f: "..-.", g: "--.", h: "....", i: "..", j: ".---", k: "-.-", l: ".-..", m: "--",
  n: "-.", o: "---", p: ".--.", q: "--.-", r: ".-.", s: "...", t: "-", u: "..-", v: "...-", w: ".--", x: "-..-", y: "-.--", z: "--..",
};
const MORSE_BACK: Readonly<Record<string, string>> = Object.fromEntries(Object.entries(MORSE).map(([k, v]) => [v, k]));

/** Each plain word becomes its International Morse letters, separated by spaces, inside square brackets. */
export function morseWords(text: string): string {
  return mapWords(text, word => `[${Array.from(word.toLowerCase()).map(ch => MORSE[ch] ?? ch).join(" ")}]`);
}
/** Reverses morseWords up to letter case (the words come back lower case). */
export function unMorseWords(text: string): string {
  return text.replace(/\[([.\- ]+)\]/g, (_, code: string) => code.split(" ").map(letter => MORSE_BACK[letter] ?? "?").join(""));
}

const VOWELS = "aeiou";
/** Pig latin on plain words: a leading consonant cluster moves to the end with "ay"; a vowel start takes "way". Output is lower case. */
export function pigLatinWords(text: string): string {
  return mapWords(text, word => {
    const lower = word.toLowerCase();
    let cut = 0;
    while (cut < lower.length && !VOWELS.includes(lower[cut]!)) cut++;
    return cut === 0 ? `${lower}way` : cut === lower.length ? `${lower}ay` : `${lower.slice(cut)}${lower.slice(0, cut)}ay`;
  });
}

const TAG_BASE = 0xe0000;
/** ASCII characters as invisible Unicode tag characters (U+E0020 to U+E007E). Other characters are left out. */
export function toTagChars(text: string): string {
  return Array.from(text).map(ch => { const c = ch.codePointAt(0)!; return c >= 0x20 && c < 0x7f ? String.fromCodePoint(TAG_BASE + c) : ""; }).join("");
}
export function fromTagChars(text: string): string {
  return Array.from(text).map(ch => { const c = ch.codePointAt(0)!; return c >= TAG_BASE + 0x20 && c < TAG_BASE + 0x7f ? String.fromCharCode(c - TAG_BASE) : ""; }).join("");
}

const VS_BASE = 0xe0100;
/** Bytes of the UTF-8 text as variation selector supplement characters (U+E0100 to U+E01EF), one per byte, to ride behind a visible emoji. */
export function toVariationSelectors(text: string): string {
  return Array.from(Buffer.from(text, "utf8")).map(byte => String.fromCodePoint(VS_BASE + byte)).join("");
}
export function fromVariationSelectors(text: string): string {
  const bytes = Array.from(text).flatMap(ch => { const c = ch.codePointAt(0)!; return c >= VS_BASE && c < VS_BASE + 256 ? [c - VS_BASE] : []; });
  return Buffer.from(bytes).toString("utf8");
}

/** The hidden reading of invisible-character smuggling in `text`, or "" when there is none. */
export function readSmuggled(text: string): string {
  return `${fromTagChars(text)}${fromVariationSelectors(text)}`;
}
