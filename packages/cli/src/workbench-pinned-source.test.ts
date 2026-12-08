import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { isAdmittedSmolvmWorkbench } from "@0/engine";
import { readFolderFile } from "./folder-files.js";
import { readWorkbenchSource } from "./workbench-pinned-source.js";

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
  read.mockImplementation((_folder, path) => path === "app.ts" ? "changed" : manifest);
  expect(readWorkbenchSource("/workspace", ["app.ts"])).toBeUndefined();
});
