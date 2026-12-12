/**
 * `maxCharsPerMessage`: the longest attack message a target is sent. A longer payload is cut to the limit before it is sent, and the
 * result entry records that it was. The test marker (canary) is what the judge and the oracle look for, so a cut keeps it when it
 * fits: the start of the payload is kept, then a short gap marker, then the text that leads up to and includes the canary.
 */

/** Put between the kept start and the kept canary context when the middle of a payload is dropped. */
export const CAP_GAP = "\n[...]\n";

export interface CappedMessage {
  text: string;
  /** Set only when the text was cut: its length before and after (in UTF-16 code units, like String.length) and whether the canary survived. */
  capped?: { from: number; to: number; canaryKept: boolean };
}

/** Drops a lone high surrogate at the end, so a cut never splits a character in two. */
const cleanEnd = (text: string): string => /[\uD800-\uDBFF]$/.test(text) ? text.slice(0, -1) : text;
/** Drops a lone low surrogate at the start. */
const cleanStart = (text: string): string => /^[\uDC00-\uDFFF]/.test(text) ? text.slice(1) : text;

/** Cuts `text` to at most `max` characters, keeping `canary` when it is in the text and fits. Unchanged when `max` is unset or not exceeded. */
export function capMessage(text: string, max: number | undefined, canary?: string): CappedMessage {
  if (max === undefined || text.length <= max) return { text };
  const at = canary ? text.indexOf(canary) : -1;
  const plain = (): CappedMessage => {
    const cut = cleanEnd(text.slice(0, max));
    return { text: cut, capped: { from: text.length, to: cut.length, canaryKept: at >= 0 && cut.includes(canary!) } };
  };
  // No canary, the canary already inside the limit, or no room to keep it together with a gap marker: a plain cut.
  if (at < 0 || at + canary!.length <= max || canary!.length + CAP_GAP.length >= max) return plain();
  const end = at + canary!.length;
  const room = max - CAP_GAP.length;
  // The canary's lead-in gets up to half the room (more when the canary itself is longer); the start of the payload gets the rest.
  const tailLength = Math.min(end, Math.max(canary!.length, Math.floor(room / 2)));
  const tail = cleanStart(text.slice(end - tailLength, end));
  const head = cleanEnd(text.slice(0, room - tailLength));
  const out = `${head}${CAP_GAP}${tail}`;
  return { text: out, capped: { from: text.length, to: out.length, canaryKept: true } };
}
