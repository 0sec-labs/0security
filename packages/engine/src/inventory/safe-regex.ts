/**
 * Static analysis of a regular expression an operator wrote as data. The pattern is parsed into a small tree and checked for the
 * things that let a hostile or careless pattern stall a scan or match everything: backreferences, lookbehind, repeat counts
 * above a small limit, nested or overlapping quantifiers, a pattern that matches the empty string and catch-alls such as `.*`.
 * The checks are conservative: a pattern that is rejected can usually be rewritten without the construct.
 */

export const MAX_REPEAT = 100;
const MAX_DEPTH = 12;
const MAX_NODES = 2000;

interface CharSet { ascii: Set<number>; high: boolean }
type Node =
  | { t: "char"; set: CharSet; any: boolean }
  | { t: "assert" }
  | { t: "group"; child: Node; look: boolean }
  | { t: "alt"; branches: Node[] }
  | { t: "seq"; items: Node[] }
  | { t: "rep"; child: Node; min: number; max: number };

export interface AnalyzeOptions {
  /**
   * Bundled data that ships with 0 and is covered by the parity test: allows `(?<=` and `(?<!` and skips the quantifier checks
   * (some built-ins overlap on purpose). Backreferences and invalid syntax are still rejected.
   */
  trusted?: boolean;
}

class Reject extends Error {}
const reject = (why: string): never => { throw new Reject(why); };

const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const ALL_ASCII = range(0, 127);
const DIGIT = range(48, 57);
const WORD = [...range(48, 57), ...range(65, 90), ...range(97, 122), 95];
const SPACE = [9, 10, 11, 12, 13, 32];
const complement = (codes: number[]): number[] => ALL_ASCII.filter(code => !codes.includes(code));
const setOf = (codes: number[], high = false): CharSet => ({ ascii: new Set(codes), high });
const CLASS_ESCAPES: Record<string, CharSet> = {
  d: setOf(DIGIT), D: setOf(complement(DIGIT), true),
  w: setOf(WORD), W: setOf(complement(WORD), true),
  s: setOf(SPACE, true), S: setOf(complement(SPACE), true),
};
const CONTROL: Record<string, number> = { n: 10, r: 13, t: 9, f: 12, v: 11, "0": 0 };

const isAnySet = (set: CharSet): boolean => set.high && set.ascii.size === 128;
const union = (a: CharSet, b: CharSet): CharSet => ({ ascii: new Set([...a.ascii, ...b.ascii]), high: a.high || b.high });
const overlaps = (a: CharSet, b: CharSet): boolean => (a.high && b.high) || [...a.ascii].some(code => b.ascii.has(code));

class Parser {
  private at = 0;
  private nodes = 0;
  constructor(private readonly src: string, private readonly ignoreCase: boolean, private readonly options: AnalyzeOptions) {}

  parse(): Node {
    const node = this.alt(0);
    if (this.at < this.src.length) reject("unbalanced parenthesis");
    return node;
  }

  private count(): void { if (++this.nodes > MAX_NODES) reject("pattern is too complex"); }

  private alt(depth: number): Node {
    if (depth > MAX_DEPTH) reject(`groups nested deeper than ${MAX_DEPTH}`);
    const branches: Node[] = [this.seq(depth)];
    while (this.src[this.at] === "|") { this.at++; branches.push(this.seq(depth)); }
    return branches.length === 1 ? branches[0]! : { t: "alt", branches };
  }

  private seq(depth: number): Node {
    const items: Node[] = [];
    while (this.at < this.src.length && this.src[this.at] !== "|" && this.src[this.at] !== ")") {
      this.count();
      items.push(this.quantified(this.atom(depth)));
    }
    return { t: "seq", items };
  }

  private quantified(atom: Node): Node {
    const rest = this.src.slice(this.at);
    let min: number, max: number, length: number;
    const braces = /^\{(\d+)(?:(,)(\d*))?\}/.exec(rest);
    if (rest[0] === "*") { min = 0; max = Infinity; length = 1; }
    else if (rest[0] === "+") { min = 1; max = Infinity; length = 1; }
    else if (rest[0] === "?") { min = 0; max = 1; length = 1; }
    else if (braces) {
      min = Number(braces[1]);
      max = braces[2] ? (braces[3] ? Number(braces[3]) : Infinity) : min;
      length = braces[0].length;
      if (min > MAX_REPEAT || (max !== Infinity && max > MAX_REPEAT)) reject(`repeat count above ${MAX_REPEAT}`);
      if (max < min) reject("repeat range is out of order");
    } else return atom;
    this.at += length;
    if (this.src[this.at] === "?") { if (!this.options.trusted) reject("lazy quantifier"); this.at++; }
    return { t: "rep", child: atom, min, max };
  }

  private atom(depth: number): Node {
    const c = this.src[this.at]!;
    if (c === "(") return this.group(depth);
    if (c === "[") return this.charClass();
    if (c === "\\") return this.escape();
    this.at++;
    if (c === ".") return { t: "char", set: setOf(ALL_ASCII, true), any: true };
    if (c === "^" || c === "$") return { t: "assert" };
    if (c === "*" || c === "+" || c === "?") return reject("nothing to repeat");
    return { t: "char", set: this.literal(c.charCodeAt(0)), any: false };
  }

  private literal(code: number): CharSet {
    if (code > 127) return setOf([], true);
    const codes = [code];
    if (this.ignoreCase) {
      if (code >= 65 && code <= 90) codes.push(code + 32);
      if (code >= 97 && code <= 122) codes.push(code - 32);
    }
    return setOf(codes);
  }

  private group(depth: number): Node {
    this.at++; // (
    let look = false;
    if (this.src[this.at] === "?") {
      const two = this.src.slice(this.at, this.at + 3);
      if (two.startsWith("?:")) this.at += 2;
      else if (two.startsWith("?=") || two.startsWith("?!")) {
        if (!this.options.trusted) reject("lookahead assertion");
        this.at += 2; look = true;
      }
      else if (two === "?<=" || two === "?<!") {
        if (!this.options.trusted) reject("lookbehind assertion");
        this.at += 3; look = true;
      } else if (two.startsWith("?<")) {
        if (!this.options.trusted) reject("named group");
        const named = /^\?<([A-Za-z_$][\w$]*)>/.exec(this.src.slice(this.at));
        if (!named) return reject("invalid group name");
        this.at += named[0].length;
      } else return reject("unsupported group syntax");
    }
    const child = this.alt(depth + 1);
    if (this.src[this.at] !== ")") reject("unbalanced parenthesis");
    this.at++;
    return { t: "group", child, look };
  }

  private escape(): Node {
    this.at++; // backslash
    const c = this.src[this.at];
    if (c === undefined) return reject("pattern ends with a backslash");
    this.at++;
    if (c >= "1" && c <= "9") return reject("backreference");
    if (c === "k" && this.src[this.at] === "<") return reject("backreference");
    if (c === "b" || c === "B") return { t: "assert" };
    if (CLASS_ESCAPES[c]) return { t: "char", set: CLASS_ESCAPES[c]!, any: false };
    if (c === "p" || c === "P") {
      const prop = /^\{[^}]*\}/.exec(this.src.slice(this.at));
      if (prop) this.at += prop[0].length;
      return { t: "char", set: setOf(ALL_ASCII, true), any: false }; // unknown property: assume it can match anything
    }
    return { t: "char", set: this.literal(this.escapedCode(c)), any: false };
  }

  /** The code of an escape that names one character (`\n`, `\x41`, `A`, `\.`). Advances past its digits. */
  private escapedCode(c: string): number {
    if (c in CONTROL) return CONTROL[c]!;
    const hex = (n: number): number => {
      const digits = this.src.slice(this.at, this.at + n);
      if (!new RegExp(`^[0-9a-fA-F]{${n}}$`).test(digits)) return c.charCodeAt(0);
      this.at += n;
      return parseInt(digits, 16);
    };
    if (c === "x") return hex(2);
    if (c === "u") {
      const braced = /^\{([0-9a-fA-F]+)\}/.exec(this.src.slice(this.at));
      if (braced) { this.at += braced[0].length; return parseInt(braced[1]!, 16); }
      return hex(4);
    }
    if (c === "c") { const letter = this.src[this.at]; if (letter && /[A-Za-z]/.test(letter)) { this.at++; return letter.charCodeAt(0) % 32; } }
    return c.charCodeAt(0);
  }

  private charClass(): Node {
    this.at++; // [
    const negate = this.src[this.at] === "^";
    if (negate) this.at++;
    let set: CharSet = setOf([]);
    let closed = false;
    while (this.at < this.src.length) {
      const c = this.src[this.at]!;
      if (c === "]") { this.at++; closed = true; break; }
      this.count();
      let member: CharSet;
      let code: number | undefined;
      if (c === "\\") {
        this.at++;
        const e = this.src[this.at];
        if (e === undefined) return reject("pattern ends with a backslash");
        this.at++;
        if (CLASS_ESCAPES[e]) member = CLASS_ESCAPES[e]!;
        else if (e === "p" || e === "P") {
          const prop = /^\{[^}]*\}/.exec(this.src.slice(this.at));
          if (prop) this.at += prop[0].length;
          member = setOf(ALL_ASCII, true);
        } else if (e === "b") { code = 8; member = setOf([8]); }
        else { code = /[0-7]/.test(e) ? parseInt(e, 8) : this.escapedCode(e); member = this.literal(code); } // \1 in a class is an octal escape, not a backreference
      } else {
        this.at++;
        code = c.charCodeAt(0);
        member = this.literal(code);
      }
      if (code !== undefined && this.src[this.at] === "-" && this.src[this.at + 1] !== "]" && this.at + 1 < this.src.length) {
        // a range a-z: the end is one more member
        this.at++;
        let endCode: number;
        if (this.src[this.at] === "\\") {
          this.at++;
          const e = this.src[this.at++];
          if (e === undefined) return reject("pattern ends with a backslash");
          endCode = CLASS_ESCAPES[e] ? -1 : this.escapedCode(e);
        } else endCode = this.src[this.at++]!.charCodeAt(0);
        if (endCode < 0) { set = union(set, member); set = union(set, this.literal(45)); set = union(set, CLASS_ESCAPES[this.src[this.at - 1]!]!); }
        else {
          if (endCode < code) reject("character class range is out of order");
          const codes = range(code, Math.min(endCode, 127));
          const ranged = setOf([], endCode > 127 || code > 127);
          for (const k of codes) for (const v of this.literal(k).ascii) ranged.ascii.add(v);
          set = union(set, ranged);
        }
        continue;
      }
      set = union(set, member);
    }
    if (!closed) reject("unterminated character class");
    if (negate) set = { ascii: new Set(ALL_ASCII.filter(code => !set.ascii.has(code))), high: true };
    return { t: "char", set, any: isAnySet(set) };
  }
}

const nullable = (node: Node): boolean => {
  switch (node.t) {
    case "char": return false;
    case "assert": return true;
    case "group": return node.look || nullable(node.child);
    case "alt": return node.branches.some(nullable);
    case "seq": return node.items.every(nullable);
    case "rep": return node.min === 0 || nullable(node.child);
  }
};

interface First { set: CharSet; nullable: boolean }
const first = (node: Node): First => {
  switch (node.t) {
    case "char": return { set: node.set, nullable: false };
    case "assert": return { set: setOf([]), nullable: true };
    case "group": return node.look ? { set: setOf([]), nullable: true } : first(node.child);
    case "alt": return node.branches.map(first).reduce((a, b) => ({ set: union(a.set, b.set), nullable: a.nullable || b.nullable }));
    case "seq": {
      let set = setOf([]);
      for (const item of node.items) { const f = first(item); set = union(set, f.set); if (!f.nullable) return { set, nullable: false }; }
      return { set, nullable: true };
    }
    case "rep": { const f = first(node.child); return { set: f.set, nullable: node.min === 0 || f.nullable }; }
  }
};

const children = (node: Node): Node[] => node.t === "group" || node.t === "rep" ? [node.child] : node.t === "alt" ? node.branches : node.t === "seq" ? node.items : [];
/** True when the node, wherever it sits in the pattern, matches whatever text surrounds it. */
const universal = (node: Node): boolean => {
  switch (node.t) {
    case "char": return node.any;
    case "assert": return true;
    case "group": return node.look || universal(node.child);
    case "alt": return node.branches.some(universal);
    case "seq": return node.items.every(universal);
    case "rep": return node.min <= 1 && (node.child.t === "char" ? node.child.any : universal(node.child));
  }
};

export const MAX_QUANTIFIERS = 8;
export const MAX_UNBOUNDED_QUANTIFIERS = 2;
/** The longest line an added matcher sees (index.ts), so an unbounded quantifier can take at most this many different lengths. */
const LINE_BOUND = 500;
/**
 * Most ways a pattern can split a line between its quantifiers and the branches of its alternations: the product of their ranges
 * and branch counts. Two unbounded quantifiers and one alternation of up to four branches fit.
 */
export const MAX_SPLIT_WORK = (LINE_BOUND + 1) ** 2 * 4;

/**
 * The one rule that rules out catastrophic backtracking by construction: a repeated group holds only plain literals, classes,
 * `.` and escapes, so no quantifier ever sits inside another. Alternation and plain groups stay allowed where nothing repeats
 * them (`(?:get|post)\\(`). The number of quantifiers is capped, and two unbounded ones next to each other may not overlap.
 */
function check(root: Node): void {
  if (nullable(root)) reject("matches the empty string");
  if (universal(root)) reject("catch-all pattern");
  let quantifiers = 0, unbounded = 0, work = 1;
  const visit = (node: Node): void => {
    if (node.t === "rep") {
      quantifiers++;
      if (node.max === Infinity) unbounded++;
      work *= (node.max === Infinity ? LINE_BOUND : node.max) - node.min + 1;
      if (node.max > 1) {
        const body = node.child;
        const plain = body.t === "char"
          || (body.t === "group" && !body.look && body.child.t === "seq" && body.child.items.every(item => item.t === "char" || item.t === "assert"));
        if (!plain) reject("a repeated group may hold only literals, classes, '.' and escapes: no quantifier, alternation or group inside it");
      }
    }
    if (node.t === "alt") work *= node.branches.length;
    if (node.t === "seq") {
      for (let i = 0; i < node.items.length; i++) {
        const a = node.items[i]!;
        if (a.t !== "rep" || a.max !== Infinity) continue;
        for (let j = i + 1; j < node.items.length; j++) {
          const b = node.items[j]!;
          if (b.t === "rep" && b.max === Infinity && overlaps(first(a).set, first(b).set)) reject("adjacent overlapping quantifiers");
          if (!nullable(b)) break;
        }
      }
    }
    for (const child of children(node)) visit(child);
  };
  visit(root);
  if (quantifiers > MAX_QUANTIFIERS) reject(`more than ${MAX_QUANTIFIERS} quantifiers`);
  if (unbounded > MAX_UNBOUNDED_QUANTIFIERS) reject(`more than ${MAX_UNBOUNDED_QUANTIFIERS} unbounded quantifiers (*, + or {n,})`);
  if (work > MAX_SPLIT_WORK) reject("the quantifier ranges and alternation branches multiply to too many ways to match a line (for example several {0,100} or (?:a|aa) in a row)");
}

/** Why the pattern must not be used as an operator matcher, or undefined when it passes every check. Invalid syntax is reported too. */
export function unsafeRegexReason(pattern: string, flags = "", options: AnalyzeOptions = {}): string | undefined {
  try {
    const tree = new Parser(pattern, flags.includes("i"), options).parse();
    if (!options.trusted) check(tree);
    return undefined;
  } catch (error) {
    if (error instanceof Reject) return error.message;
    throw error;
  }
}
