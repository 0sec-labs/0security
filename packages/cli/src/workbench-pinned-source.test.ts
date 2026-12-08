import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { isAdmittedSmolvmWorkbench } from "@0/engine";
import { readFolderFile } from "./folder-files.js";
import { readWorkbenchPrDiff, readWorkbenchSource, workbenchDiffPaths } from "./workbench-pinned-source.js";

vi.mock("@0/engine", async importOriginal => ({
  ...await importOriginal<typeof import("@0/engine")>(),
  isAdmittedSmolvmWorkbench: vi.fn(),
}));
vi.mock("./folder-files.js", async importOriginal => ({
  ...await importOriginal<typeof import("./folder-files.js")>(),
  readFolderFile: vi.fn(),
}));

it("requires admission and matches every snapshot file with its host-supplied hash", () => {
  const head = "a".repeat(40);
  const content = "export const enabled = true;\n";
  const digest = createHash("sha256").update(content).digest("hex");
  const manifest = JSON.stringify({ head, files: [{ path: "app.ts", digest }] });
  const read = vi.mocked(readFolderFile).mockImplementation((_folder, path) => path === "app.ts" ? content : manifest);
  vi.mocked(isAdmittedSmolvmWorkbench).mockReturnValue(false);
  expect(readWorkbenchSource("/workspace", ["app.ts"])).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  vi.mocked(isAdmittedSmolvmWorkbench).mockReturnValue(true);
  expect(readWorkbenchSource("/workspace", ["app.ts"])).toEqual({ head, files: [{ path: "app.ts", content }] });
  expect(readWorkbenchSource("/workspace", ["extra.ts"])).toBeUndefined();
  expect(readWorkbenchSource("/workspace", ["extra.ts"], undefined, true)).toBeUndefined();
  read.mockImplementation((_folder, path) => path === "app.ts" ? "changed" : manifest);
  expect(readWorkbenchSource("/workspace", ["app.ts"])).toBeUndefined();
});

it("uses only the pinned host diff for the requested ref, including its added-line evidence", () => {
  const head = "a".repeat(40), base = "b".repeat(40);
  const content = "export const enabled = true;\n";
  const digest = createHash("sha256").update(content).digest("hex");
  const prFiles = [{ path: "app.ts", patch: "@@ -1 +1 @@\n+export const enabled = true;", addedLines: [[1, 1]] }];
  const manifest = JSON.stringify({ head, files: [{ path: "app.ts", digest }], diff: { ref: "HEAD~1", base, prFiles } });
  vi.mocked(isAdmittedSmolvmWorkbench).mockReturnValue(true);
  vi.mocked(readFolderFile).mockImplementation((_folder, path) => path === "app.ts" ? content : manifest);
  expect(workbenchDiffPaths("/workspace", "HEAD")).toBeUndefined();
  expect(workbenchDiffPaths("/workspace", "HEAD~1")).toEqual(["app.ts"]);
  expect(readWorkbenchSource("/workspace", ["app.ts"])).toBeUndefined();
  const source = readWorkbenchSource("/workspace", ["app.ts"], "HEAD~1");
  expect(source).toEqual({ head, base, files: [{ path: "app.ts", content }] });
  expect(readWorkbenchPrDiff("/workspace", source!, "HEAD~1")).toEqual({ base, head, files: prFiles });
});
