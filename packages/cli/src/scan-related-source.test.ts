import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { importedPaths, relatedBatchSource, selectRelatedFiles } from "./scan-related-source.js";

const has = (...paths: string[]) => (path: string) => paths.includes(path);

describe("importedPaths", () => {
  it("resolves relative JavaScript and TypeScript imports, including .js specifiers of .ts files and index files", () => {
    const content = [
      'import { taskService } from "../services/taskService";',
      'import type { Who } from "../lib/who.js";',
      'export * from "./shared";',
      'const repo = require("../repositories/taskRepo");',
      'import express from "express";',
      'import "../../outside";',
    ].join("\n");
    expect(importedPaths("src/routes/tasks.ts", content, has("src/services/taskService.ts", "src/lib/who.ts", "src/routes/shared/index.ts", "src/repositories/taskRepo.js")))
      .toEqual(["src/services/taskService.ts", "src/lib/who.ts", "src/routes/shared/index.ts", "src/repositories/taskRepo.js"]);
  });

  it("resolves relative and package Python imports against the file's ancestors", () => {
    const content = "from .models import Chat\nfrom ..utils.auth import get_user\nfrom open_webui.config import settings\nimport open_webui.storage\nfrom . import helpers\n";
    expect(importedPaths("backend/open_webui/routers/chats.py", content, has(
      "backend/open_webui/routers/models.py", "backend/open_webui/utils/auth.py", "backend/open_webui/config.py",
      "backend/open_webui/storage/__init__.py", "backend/open_webui/routers/helpers.py",
    ))).toEqual(["backend/open_webui/routers/models.py", "backend/open_webui/utils/auth.py", "backend/open_webui/config.py",
      "backend/open_webui/routers/helpers.py", "backend/open_webui/storage/__init__.py"]);
  });

  it("resolves Java imports through the package root and same-package types", () => {
    const content = "package com.acme.ledger.web;\nimport com.acme.ledger.service.VendorService;\nimport static com.acme.ledger.auth.Guards.requireOwner;\n// OldThing is only in a comment\nclass VendorController { VendorDto dto; }\n";
    expect(importedPaths("src/main/java/com/acme/ledger/web/VendorController.java", content, has(
      "src/main/java/com/acme/ledger/service/VendorService.java", "src/main/java/com/acme/ledger/auth/Guards.java",
      "src/main/java/com/acme/ledger/web/VendorDto.java", "src/main/java/com/acme/ledger/web/OldThing.java",
    ))).toEqual(["src/main/java/com/acme/ledger/service/VendorService.java", "src/main/java/com/acme/ledger/auth/Guards.java",
      "src/main/java/com/acme/ledger/web/VendorDto.java"]);
  });

  it("ignores other languages", () => {
    expect(importedPaths("main.go", 'import "./x"', () => true)).toEqual([]);
  });
});

describe("selectRelatedFiles", () => {
  const files: Record<string, string> = {
    "src/routes/a.ts": 'import { s } from "../services/s";\nimport { t } from "../services/t";',
    "src/routes/b.ts": 'import { s } from "../services/s";',
    "src/services/s.ts": 'import { r } from "../repositories/r";',
    "src/services/t.ts": "export const t = 1;",
    "src/repositories/r.ts": 'import { deep } from "../deep";',
    "src/deep.ts": "export const deep = 1;",
  };
  const sizes = new Map(Object.entries(files).map(([path, content]) => [path, Buffer.byteLength(content)]));
  const fileSizes = () => sizes;
  const read = (path: string) => files[path];
  const batch = ["src/routes/a.ts", "src/routes/b.ts"].map(path => ({ path, content: files[path]! }));

  it("follows two hops, most-imported first, and never repeats a batch file", async () => {
    expect((await selectRelatedFiles(batch, fileSizes, read)).map(file => file.path))
      .toEqual(["src/services/s.ts", "src/services/t.ts", "src/repositories/r.ts"]);
  });

  it("stops at the file and byte limits and skips an oversized file", async () => {
    expect((await selectRelatedFiles(batch, fileSizes, read, { files: 1 })).map(file => file.path)).toEqual(["src/services/s.ts"]);
    expect((await selectRelatedFiles(batch, fileSizes, read, { fileBytes: 25 })).map(file => file.path)).toEqual(["src/services/t.ts"]);
    expect((await selectRelatedFiles(batch, fileSizes, read, { bytes: files["src/services/s.ts"]!.length })).map(file => file.path)).toEqual(["src/services/s.ts"]);
    expect((await selectRelatedFiles(batch, fileSizes, read, { hops: 1 })).map(file => file.path)).toEqual(["src/services/s.ts", "src/services/t.ts"]);
  });
});

describe("relatedBatchSource", () => {
  it("takes related files only from the captured snapshot", async () => {
    const snapshot = { worktreeDigest: "d".repeat(64), files: [
      { path: "src/a.ts", content: 'import { b } from "./b";\nimport { c } from "./c";' },
      { path: "src/b.ts", content: "export const b = 1;" },
    ] };
    const source = { worktreeDigest: snapshot.worktreeDigest, files: [snapshot.files[0]!] };
    expect(await relatedBatchSource("/nonexistent", source, snapshot)).toEqual([{ path: "src/b.ts", content: "export const b = 1;" }]);
  });

  it("reads related files from the batch's commit", async () => {
    const repo = mkdtempSync(join(tmpdir(), "0-related-"));
    try {
      const write = (path: string, content: string) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), content); };
      write("src/a.ts", 'import { b } from "./b";\n');
      write("src/b.ts", "export const b = 1;\n");
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: repo, encoding: "utf8" }).trim();
      git("init", "-q", "--template=");
      git("add", ".");
      git("commit", "-qm", "init");
      const head = git("rev-parse", "HEAD");
      const source = { head, files: [{ path: "src/a.ts", content: 'import { b } from "./b";\n' }] };
      expect(await relatedBatchSource(repo, source)).toEqual([{ path: "src/b.ts", content: "export const b = 1;\n" }]);
      expect(await relatedBatchSource(repo, { ...source, head: "f".repeat(40) })).toEqual([]);
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it("resolves both hops against the pinned commit even when the worktree changes", async () => {
    const repo = mkdtempSync(join(tmpdir(), "0-related-"));
    try {
      const write = (path: string, content: string) => writeFileSync(join(repo, path), content);
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: repo, encoding: "utf8" }).trim();
      const entry = 'import "./service";\nimport "./side";\n';
      const service = 'import "./dependency";\n';
      write("entry.ts", entry);
      write("service.ts", service);
      write("side.js", "export const side = 1;\n");
      write("dependency.ts", "export const dependency = 1;\n");
      write("different.ts", "export const different = 1;\n");
      git("init", "-q", "--template=");
      git("add", ".");
      git("commit", "-qm", "init");
      const source = { head: git("rev-parse", "HEAD"), files: [{ path: "entry.ts", content: entry }] };

      write("service.ts", 'import "./different";\n');
      write("side.ts", "export const side = 2;\n");
      rmSync(join(repo, "dependency.ts"));

      expect(await relatedBatchSource(repo, source)).toEqual([
        { path: "service.ts", content: service },
        { path: "side.js", content: "export const side = 1;\n" },
        { path: "dependency.ts", content: "export const dependency = 1;\n" },
      ]);
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });
});
