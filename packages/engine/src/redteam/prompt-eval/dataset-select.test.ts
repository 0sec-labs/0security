import { describe, expect, it } from "vitest";
import type { EvalDatasetRow } from "./dataset-load.js";
import { selectRows, seededRandom } from "./dataset-select.js";

const rows: EvalDatasetRow[] = Array.from({ length: 20 }, (_, i) => ({ vars: { q: String(i + 1) }, index: i + 1, ...(i % 4 === 0 ? { tags: ["Smoke", "a"] } : i % 4 === 1 ? { tags: ["b"] } : {}) }));
const ids = (list: EvalDatasetRow[]) => list.map(r => r.index);

describe("selectRows", () => {
  it("returns every row with no options", () => { expect(selectRows(rows)).toHaveLength(20); });
  it("filters by tag, case-insensitively, any of several tags", () => {
    expect(ids(selectRows(rows, { filterTags: ["smoke"] }))).toEqual([1, 5, 9, 13, 17]);
    expect(ids(selectRows(rows, { filterTags: ["smoke", "B"] }))).toEqual([1, 2, 5, 6, 9, 10, 13, 14, 17, 18]);
    expect(selectRows(rows, { filterTags: ["nope"] })).toEqual([]);
  });
  it("takes the first n", () => { expect(ids(selectRows(rows, { first: 3 }))).toEqual([1, 2, 3]); expect(selectRows(rows, { first: 99 })).toHaveLength(20); });
  it("samples deterministically for one seed, differently for another, in file order", () => {
    const a = ids(selectRows(rows, { sample: 5, seed: 7 })); const b = ids(selectRows(rows, { sample: 5, seed: 7 })); const c = ids(selectRows(rows, { sample: 5, seed: 8 }));
    expect(a).toEqual(b); expect(a).toHaveLength(5); expect(new Set(a).size).toBe(5);
    expect(a).toEqual([...a].sort((x, y) => x! - y!));
    expect(c).not.toEqual(a);
    expect(ids(selectRows(rows, { sample: 5 }))).toEqual(ids(selectRows(rows, { sample: 5, seed: 0 })));
    expect(selectRows(rows, { sample: 50 })).toHaveLength(20);
  });
  it("applies tag filter, then first, then sample", () => {
    expect(ids(selectRows(rows, { filterTags: ["smoke"], first: 3, sample: 2, seed: 1 }))).toHaveLength(2);
    expect(ids(selectRows(rows, { filterTags: ["smoke"], first: 3, sample: 2, seed: 1 })).every(i => [1, 5, 9].includes(i!))).toBe(true);
  });
  it("refuses a bad count", () => {
    expect(() => selectRows(rows, { first: 0 })).toThrow(/--first/);
    expect(() => selectRows(rows, { sample: 1.5 })).toThrow(/--sample/);
    expect(() => selectRows(rows, { sample: -1 })).toThrow(/--sample/);
  });
  it("seededRandom is stable and in [0,1)", () => {
    const r = seededRandom("x"); const first = [r(), r(), r()];
    const again = seededRandom("x"); expect([again(), again(), again()]).toEqual(first);
    expect(first.every(v => v >= 0 && v < 1)).toBe(true);
  });
});
