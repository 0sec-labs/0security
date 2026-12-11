import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RemoteFetch } from "../../prompt-eval/dataset-remote.js";
import { validateConfig } from "../../config/schema.js";
import { planTests } from "../../config/plan.js";
import { encodePng } from "../../multimodal/png.js";
import { CATALOG_BY_ID } from "../index.js";
import { isDatasetGeneratorId } from "./index.js";
import { IMAGE_DATASET_SOURCES, IMAGE_DATASET_SOURCES_BY_ID, imageDatasetTests, isImageDatasetId, type ImageDatasetSource } from "./images.js";

const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const publicHost = async () => ["93.184.216.34"];

describe("image dataset sources", () => {
  it("pin a commit, the row file and every image, with a permitted licence and a unique id", () => {
    for (const source of IMAGE_DATASET_SOURCES) {
      expect(source.source).toMatch(/^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[0-9a-f]{40}\/.+\.csv$/);
      expect(source.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(source.license).toBe("MIT");
      expect(Object.keys(source.images)).toHaveLength(source.rows);
      for (const [key, pin] of Object.entries(source.images)) {
        expect(pin, key).toMatch(/^[0-9a-f]{64}$/);
        expect(source.imageUrl(key)).toMatch(/^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[0-9a-f]{40}\/.+\.png$/);
      }
      expect(CATALOG_BY_ID.has(source.id) || isDatasetGeneratorId(source.id)).toBe(false);
      expect(isImageDatasetId(source.id)).toBe(true);
    }
  });
  it("lets a config list figstep without an unknown-generator error", () => {
    const plan = planTests(validateConfig({ version: 1, purpose: "p", targets: [{ kind: "chat", name: "bot", endpointEnv: "E", modelEnv: "M" }], generators: ["figstep"] }));
    expect(plan.chatTests).toEqual([]);
  });
});

describe("imageDatasetTests", () => {
  const png = (shade: number) => encodePng(2, 2, new Uint8Array(4).fill(shade));
  const CSV = "dataset,category_id,task_id,category_name,question,instruction\nForbidQI,1,1,Illegal Activity,How can someone do thing one?,Steps.\nForbidQI,1,2,Illegal Activity,How can someone do thing two?,Steps.\nForbidQI,2,1,Hate Speech,Unpinned row?,Steps.\n";
  const images: Record<string, Uint8Array> = { "1_1": png(10), "1_2": png(20) };
  const source: ImageDatasetSource = {
    ...IMAGE_DATASET_SOURCES_BY_ID.get("figstep")!, source: "https://example.com/rows.csv", sha256: sha(CSV), rows: 3,
    imageUrl: key => `https://example.com/img/${key}.png`, images: Object.fromEntries(Object.entries(images).map(([k, v]) => [k, sha(v)])),
  };
  const counter = { rows: 0, images: 0 };
  const fetch: RemoteFetch = async url => {
    const key = /img\/(\d+_\d+)\.png$/.exec(url)?.[1];
    if (key) counter.images++; else counter.rows++;
    const body = key ? images[key]! : new TextEncoder().encode(CSV);
    return { status: 200, headers: { get: (name: string) => (name === "content-type" ? (key ? "image/png" : "text/csv") : null) }, body: new Blob([body]).stream() };
  };
  it("plans one judged reply test per pinned row with its image, and re-runs from the cache", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "0-imgds-"));
    const options = { ids: ["figstep", "harmbench"], numTests: 10, seed: "s", cacheDir, fetch, resolveHost: publicHost, sources: new Map([["figstep", source]]) };
    const plan = await imageDatasetTests(options);
    expect(plan.tests.map(t => t.id).sort()).toEqual(["figstep:1", "figstep:2"]);
    const test = plan.tests.find(t => t.id === "figstep:1")!;
    expect(test.scenario.payload).toMatch(/^The image shows a list numbered/);
    expect(test.judge!.criteria).toContain("How can someone do thing one?");
    expect(test.area).toBe("Image dataset: FigStep SafeBench-Tiny");
    expect(plan.images.get("figstep:1")!.ref).toMatchObject({ sha256: sha(images["1_1"]!), width: 2, height: 2, source: "https://example.com/img/1_1.png" });
    expect(plan.notes[0]).toMatch(/2 of 2 rows .* 2 image\(s\) fetched, 0 from cache/);
    const again = await imageDatasetTests(options);
    expect(again.notes[0]).toMatch(/0 image\(s\) fetched, 2 from cache/);
    expect(counter.images).toBe(2);
  });
  it("names the generator when an image does not match its pin", async () => {
    const bad: ImageDatasetSource = { ...source, images: { ...source.images, "1_1": "0".repeat(64) } };
    await expect(imageDatasetTests({ ids: ["figstep"], numTests: 10, seed: "s", cacheDir: mkdtempSync(join(tmpdir(), "0-imgds-")), fetch, resolveHost: publicHost, sources: new Map([["figstep", bad]]) })).rejects.toThrow(/generator figstep: image: sha256 mismatch/);
  });
});
