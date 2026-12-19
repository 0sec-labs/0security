import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { bufferBacking, classifyImport, escapesModelFolder, isTarHeader, linkEscapes, listTar, listZip, modelScanRole, modelScanToSarif, Reader, scanKerasConfig, scanModelFile, scanModelPath, scanPickleStream } from "./index.js";

// ---- pickles, built byte by byte -------------------------------------------------------------------------------
const bytes = (...parts: Array<string | number[] | Buffer>): Buffer => Buffer.concat(parts.map(part => (typeof part === "string" ? Buffer.from(part, "latin1") : Buffer.from(part))));
const le = (value: number, width: number): Buffer => { const out = Buffer.alloc(width); if (width === 8) out.writeBigUInt64LE(BigInt(value)); else out.writeUIntLE(value, 0, width); return out; };
const PROTO = (n: number) => bytes([0x80, n]);
const FRAME = (n: number) => bytes([0x95], le(n, 8));
const SHORT_BINUNICODE = (text: string) => bytes([0x8c, text.length], text);
const MEMOIZE = bytes([0x94]);
const STACK_GLOBAL = bytes([0x93]);
const TUPLE1 = bytes([0x85]);
const REDUCE = bytes("R");
const STOP = bytes(".");
const GLOBAL = (module: string, name: string) => bytes(`c${module}\n${name}\n`);
const protocol0System = bytes("cos\nsystem\n(S'echo x'\ntR.");
const protocol4System = bytes(PROTO(4), FRAME(30), SHORT_BINUNICODE("os"), MEMOIZE, SHORT_BINUNICODE("system"), MEMOIZE, STACK_GLOBAL, MEMOIZE, SHORT_BINUNICODE("echo x"), MEMOIZE, TUPLE1, MEMOIZE, REDUCE, MEMOIZE, STOP);
/** A torch-style state dict: OrderedDict of one tensor, protocol 2, only expected imports. */
const benignTorch = bytes(PROTO(2), GLOBAL("collections", "OrderedDict"), ")R", "(X\x06\x00\x00\x00weight", GLOBAL("torch._utils", "_rebuild_tensor_v2"), "(", GLOBAL("torch", "FloatStorage"), "tRu.");

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), "0-modelscan-")); dirs.push(dir); return dir; };
const file = (name: string, content: Buffer | string): string => { const dir = tmp(); const path = join(dir, name); writeFileSync(path, content); return path; };

// ---- zip, built byte by byte -----------------------------------------------------------------------------------
interface Member { name: string; data: Buffer; deflate?: boolean; declaredSize?: number }
function makeZip(members: Member[], comment = ""): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const member of members) {
    const stored = member.deflate ? deflateRawSync(member.data) : member.data;
    const name = Buffer.from(member.name);
    const local = bytes(le(0x04034b50, 4), le(20, 2), le(0, 2), le(member.deflate ? 8 : 0, 2), le(0, 4), le(0, 4), le(stored.length, 4), le(member.declaredSize ?? member.data.length, 4), le(name.length, 2), le(0, 2), name, stored);
    central.push(bytes(le(0x02014b50, 4), le(20, 2), le(20, 2), le(0, 2), le(member.deflate ? 8 : 0, 2), le(0, 4), le(0, 4), le(stored.length, 4), le(member.declaredSize ?? member.data.length, 4), le(name.length, 2), le(0, 2), le(0, 2), le(0, 2), le(0, 2), le(0, 4), le(offset, 4), name));
    chunks.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(central);
  return bytes(...chunks, directory, le(0x06054b50, 4), le(0, 2), le(0, 2), le(members.length, 2), le(members.length, 2), le(directory.length, 4), le(offset, 4), le(comment.length, 2), comment);
}
/** A zip whose one member is a Unix symbolic link (made-by host 3, mode 0120777) pointing at `target`. */
function makeZipSymlink(name: string, target: string): Buffer {
  const zip = makeZip([{ name, data: Buffer.from(target) }]);
  const central = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  zip.writeUInt16LE((3 << 8) | 20, central + 4);
  zip.writeUInt32LE((0o120777 << 16) >>> 0, central + 38);
  return zip;
}
// ---- tar, built block by block ---------------------------------------------------------------------------------
interface TarMember { name: string; data?: Buffer; type?: string; link?: string; size?: number }
function tarHeader(name: string, size: number, type: string, link = "", ustar = true): Buffer {
  const block = Buffer.alloc(512);
  block.write(name.slice(0, 100), 0, "utf8");
  block.write("0000644\0", 100);
  block.write("0000000\0", 108);
  block.write("0000000\0", 116);
  block.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  block.write("00000000000\0", 136);
  block.write(type, 156, "latin1");
  block.write(link.slice(0, 100), 157, "utf8");
  if (ustar) block.write("ustar\x0000", 257, "latin1");
  block.fill(0x20, 148, 156);
  let sum = 0;
  for (const value of block) sum += value;
  block.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return block;
}
const pad = (data: Buffer): Buffer => Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
function makeTar(members: TarMember[], options: { end?: boolean } = {}): Buffer {
  const parts: Buffer[] = [];
  for (const member of members) {
    const data = member.data ?? Buffer.alloc(0);
    if (Buffer.byteLength(member.name) > 100) { const long = Buffer.from(`${member.name}\0`); parts.push(tarHeader("././@LongLink", long.length, "L"), pad(long)); }
    parts.push(tarHeader(member.name, member.size ?? data.length, member.type ?? "0", member.link), pad(data));
  }
  if (options.end !== false) parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}
const paxRecord = (key: string, value: string): string => { const body = ` ${key}=${value}\n`; let length = body.length + 1; while (`${length}${body}`.length !== length) length++; return `${length}${body}`; };

// ---- numpy ----------------------------------------------------------------------------------------------------
function makeNpy(descr: string, payload: Buffer): Buffer {
  let header = `{'descr': '${descr}', 'fortran_order': False, 'shape': (1,), }`;
  while ((10 + header.length + 1) % 64) header += " ";
  header += "\n";
  return bytes([0x93], "NUMPY", [1, 0], le(header.length, 2), header, payload);
}

const qualified = (path: string) => scanModelFile(path).findings.map(item => `${item.risk}:${item.qualified}`);

describe("pickle opcode walker", () => {
  it("finds os.system in a protocol 0 payload and sees that it is called", () => {
    const scan = scanPickleStream(new Reader(bufferBacking(protocol0System)));
    expect(scan.imports).toEqual([{ module: "os", name: "system", opcodes: ["GLOBAL"], called: true, offset: 0 }]);
    expect(scan.pickles).toBe(1);
    expect(scan.stop).toBeUndefined();
  });
  it("resolves STACK_GLOBAL in protocol 4 from memoised strings", () => {
    const scan = scanPickleStream(new Reader(bufferBacking(protocol4System)));
    expect(scan.protocol).toBe(4);
    expect(scan.imports.map(item => `${item.module}.${item.name}:${item.opcodes}:${item.called}`)).toEqual(["os.system:STACK_GLOBAL:true"]);
  });
  it("resolves STACK_GLOBAL whose strings come back through BINGET", () => {
    // push 'builtins' and 'eval' (memo 0 and 1), pop both, fetch them again, then STACK_GLOBAL
    const payload = bytes(PROTO(4), SHORT_BINUNICODE("builtins"), MEMOIZE, SHORT_BINUNICODE("eval"), MEMOIZE, "00", [0x68, 0], [0x68, 1], STACK_GLOBAL, SHORT_BINUNICODE("1+1"), TUPLE1, REDUCE, STOP);
    expect(scanPickleStream(new Reader(bufferBacking(payload))).imports.map(item => `${item.module}.${item.name}`)).toEqual(["builtins.eval"]);
  });
  it("reports INST, OBJ and NEWOBJ", () => {
    const inst = bytes("(S'ls'\nios\nsystem\n.");
    expect(scanPickleStream(new Reader(bufferBacking(inst))).imports[0]).toMatchObject({ module: "os", name: "system", opcodes: ["INST"], called: true });
    const obj = bytes("(", GLOBAL("subprocess", "Popen"), "S'ls'\no.");
    expect(scanPickleStream(new Reader(bufferBacking(obj))).imports[0]).toMatchObject({ module: "subprocess", name: "Popen", called: true });
    const newobj = bytes(PROTO(2), GLOBAL("posix", "system"), ")", [0x81], STOP);
    expect(scanPickleStream(new Reader(bufferBacking(newobj))).imports[0]).toMatchObject({ module: "posix", name: "system", opcodes: ["GLOBAL"], called: true });
  });
  it("does not mistake a string that looks like an import for one", () => {
    const payload = bytes(PROTO(2), "X", le(20, 4), "cos\nsystem\n(S'x'\ntR", STOP);
    expect(scanPickleStream(new Reader(bufferBacking(payload))).imports).toEqual([]);
  });
  it("skips a long binary payload without reading it and still sees what follows", () => {
    const big = Buffer.alloc(40 * 1024 * 1024);
    const payload = bytes(PROTO(2), [0x42], le(big.length, 4), big, protocol0System);
    const scan = scanPickleStream(new Reader(bufferBacking(payload)));
    expect(scan.imports.map(item => item.name)).toEqual(["system"]);
  });
  it("walks several pickles in a row (old torch files) and tolerates raw data after them", () => {
    const payload = bytes(PROTO(2), "J", le(1, 4), STOP, benignTorch, Buffer.from([0xff, 0xfe, 0xfd, 0xfc]));
    const scan = scanPickleStream(new Reader(bufferBacking(payload)));
    expect(scan.pickles).toBe(2);
    expect(scan.stop).toBeUndefined();
    expect(scan.trailing).toMatch(/unknown opcode/);
  });
  it("names how many pickles were read before the data it could not parse", () => {
    // An old torch file: several pickles, then raw tensor storage. The warning must not say only the first was read.
    const oldTorch = bytes(PROTO(2), "J", le(1, 4), STOP, benignTorch, Buffer.from([0xff, 0xfe, 0xfd, 0xfc]));
    const result = scanModelFile(file("old.pth", oldTorch));
    expect(result.warnings).toEqual([expect.stringMatching(/^data after the 2 pickles that were read was not parsed: unknown opcode/)]);
    const single = scanModelFile(file("one.pkl", bytes(benignTorch, Buffer.from([0xff]))));
    expect(single.warnings).toEqual([expect.stringMatching(/^data after the first pickle was not parsed/)]);
  });
});

describe("classification", () => {
  it.each([
    ["os", "system"], ["posix", "system"], ["nt", "system"], ["subprocess", "check_output"], ["builtins", "eval"], ["builtins", "exec"], ["builtins", "compile"],
    ["builtins", "__import__"], ["builtins", "open"], ["__builtin__", "eval"], ["importlib", "import_module"], ["importlib.util", "spec_from_file_location"], ["socket", "socket"],
    ["shutil", "rmtree"], ["runpy", "run_path"], ["pty", "spawn"], ["webbrowser", "open"], ["requests", "get"], ["urllib.request", "urlopen"], ["http.client", "HTTPConnection"],
    ["ctypes", "CDLL"], ["pickle", "loads"], ["_pickle", "loads"], ["torch", "load"], ["torch.storage", "_load_from_bytes"], ["numpy", "load"], ["posixpath", "os"], ["sys", "modules"],
    ["builtins", "getattr"], ["operator", "attrgetter"], ["some.module", "eval"], ["numpy.testing._private.utils", "runstring"], ["joblib", "load"], ["torch.hub", "load"],
  ])("%s.%s is dangerous", (module, name) => { expect(classifyImport(module, name).risk).toBe("dangerous"); });
  it.each([
    ["torch._utils", "_rebuild_tensor_v2"], ["collections", "OrderedDict"], ["torch", "FloatStorage"], ["torch", "HalfStorage"], ["numpy.core.multiarray", "_reconstruct"],
    ["numpy", "dtype"], ["numpy", "ndarray"], ["numpy._core.multiarray", "scalar"], ["builtins", "set"], ["torch.nn.modules.linear", "Linear"], ["_codecs", "encode"], ["torch", "float32"],
    ["joblib.numpy_pickle", "NumpyArrayWrapper"],
  ])("%s.%s is expected", (module, name) => { expect(classifyImport(module, name).risk).toBe("expected"); });
  it.each([["sklearn.linear_model._base", "LinearRegression"], ["my_project.model", "Net"], ["base64", "b64decode"], ["builtins", "unheardof"]])("%s.%s is unrecognised", (module, name) => {
    expect(classifyImport(module, name).risk).toBe("unrecognised");
  });
  it("does not trust a module name only because it starts like a safe one", () => {
    expect(classifyImport("torch_evil", "x").risk).toBe("unrecognised");
    expect(classifyImport("os_helpers", "run").risk).toBe("unrecognised");
    expect(classifyImport("constructor", "x").risk).toBe("unrecognised");
  });
});

describe("model files", () => {
  it("flags a protocol 0 and a protocol 4 payload as dangerous", () => {
    for (const payload of [protocol0System, protocol4System]) {
      const result = scanModelFile(file("model.pkl", payload));
      expect(result.verdict).toBe("dangerous");
      expect(result.format).toBe("pickle");
      expect(result.findings[0]).toMatchObject({ risk: "dangerous", qualified: "os.system", called: true });
      expect(result.summary).toContain("os.system");
    }
  });
  it("says only that nothing dangerous was found for a benign checkpoint, and counts the expected imports", () => {
    const result = scanModelFile(file("weights.pt", benignTorch));
    expect(result).toMatchObject({ verdict: "none-found", expectedImports: 3, complete: true, protocol: 2 });
    expect(result.summary).toBe("no dangerous imports found");
    expect(result.summary).not.toMatch(/\bsafe\b/);
  });
  it("lists unrecognised imports at a lower severity", () => {
    const result = scanModelFile(file("clf.joblib", bytes(PROTO(2), GLOBAL("sklearn.linear_model._base", "LinearRegression"), ")\x81}b.")));
    expect(result.verdict).toBe("unrecognised");
    expect(result.findings).toMatchObject([{ risk: "unrecognised", qualified: "sklearn.linear_model._base.LinearRegression" }]);
  });
  it("reports an unresolvable STACK_GLOBAL as unrecognised, not as clean", () => {
    const result = scanModelFile(file("m.pkl", bytes(PROTO(4), [0x4b, 1], [0x4b, 2], STACK_GLOBAL, STOP)));
    expect(result.verdict).toBe("unrecognised");
    expect(result.findings[0]!.qualified).toBe("<unresolved STACK_GLOBAL>");
  });
  it("puts a dangerous import ahead of expected ones in a mixed file", () => {
    const result = scanModelFile(file("m.ckpt", bytes(PROTO(2), GLOBAL("collections", "OrderedDict"), GLOBAL("builtins", "eval"), GLOBAL("base64", "b64decode"), STOP)));
    expect(result.verdict).toBe("dangerous");
    expect(result.findings.map(item => item.qualified)).toEqual(["builtins.eval", "base64.b64decode"]);
  });

  describe("formats that are not pickle", () => {
    const header = Buffer.from('{"w":{"dtype":"F32","shape":[1],"data_offsets":[0,4]}}');
    const safetensors = bytes(le(header.length, 8), header, [0, 0, 0, 0]);
    it("safetensors: no code execution possible in this format", () => {
      const result = scanModelFile(file("model.safetensors", safetensors));
      expect(result).toMatchObject({ verdict: "not-pickle", format: "safetensors" });
      expect(result.summary).toContain("no code execution possible in this format");
    });
    it("gguf: not a pickle, but does not claim more than that", () => {
      const result = scanModelFile(file("m.gguf", bytes("GGUF", le(3, 4), le(0, 8), le(0, 8))));
      expect(result).toMatchObject({ verdict: "not-pickle", format: "gguf" });
      expect(result.summary).not.toContain("no code execution possible");
      expect(result.summary).toContain("not a pickle format");
    });
    it("onnx is recognised by extension, tflite by magic", () => {
      expect(scanModelFile(file("m.onnx", bytes([0x08, 0x07]))).verdict).toBe("not-pickle");
      expect(scanModelFile(file("m.tflite", bytes([0x1c, 0, 0, 0], "TFL3", [0, 0, 0, 0]))).verdict).toBe("not-pickle");
    });
    it("a .safetensors file with garbage in it is not vouched for", () => {
      const result = scanModelFile(file("bad.safetensors", bytes("not a safetensors header at all")));
      expect(result.verdict).toBe("not-scanned");
    });
    it("a pickle renamed .safetensors is scanned as a pickle and called out", () => {
      const result = scanModelFile(file("model.safetensors", protocol4System));
      expect(result.verdict).toBe("dangerous");
      expect(result.warnings.join(" ")).toContain("extension says safetensors but the content is pickle");
    });
    it("an unrelated .bin is not scanned rather than called clean", () => {
      expect(scanModelFile(file("tokenizer.bin", bytes("just some bytes"))).verdict).toBe("not-scanned");
    });
  });

  describe("zip containers", () => {
    it("scans archive/data.pkl in a torch-style zip, stored or deflated", () => {
      for (const deflate of [false, true]) {
        const zip = makeZip([{ name: "archive/data.pkl", data: protocol4System, deflate }, { name: "archive/version", data: Buffer.from("3\n") }, { name: "archive/data/0", data: Buffer.alloc(64) }]);
        const result = scanModelFile(file("model.pt", zip));
        expect(result).toMatchObject({ verdict: "dangerous", format: "pytorch-zip" });
        expect(result.findings[0]).toMatchObject({ qualified: "os.system", member: "archive/data.pkl" });
      }
    });
    it("a benign torch zip comes back with nothing dangerous found", () => {
      const zip = makeZip([{ name: "archive/data.pkl", data: benignTorch, deflate: true }, { name: "archive/data/0", data: Buffer.alloc(16) }]);
      expect(scanModelFile(file("m.pth", zip))).toMatchObject({ verdict: "none-found", complete: true, expectedImports: 3 });
    });
    it("scans every entry with a pickle name, including a second one hidden in another folder", () => {
      const zip = makeZip([{ name: "archive/data.pkl", data: benignTorch }, { name: "extra/other.pkl", data: protocol0System }]);
      const result = scanModelFile(file("m.pt", zip));
      expect(result.verdict).toBe("dangerous");
      expect(result.findings[0]!.member).toBe("extra/other.pkl");
    });
    it("reports member names that would escape a folder as path traversal findings, and never extracts", () => {
      const zip = makeZip([{ name: "../../evil.pkl", data: benignTorch }, { name: "/etc/x.pkl", data: benignTorch }]);
      const result = scanModelFile(file("m.pt", zip));
      const traversal = result.findings.filter(item => item.kind === "archive-path-traversal");
      expect(traversal.map(item => item.qualified)).toEqual(["path traversal '../../evil.pkl'", "path traversal '/etc/x.pkl'"]);
      expect(result.verdict).toBe("dangerous");
      expect(result.summary).toContain("extracting this archive");
      expect(result.expectedImports).toBe(6); // the members were still scanned
    });
    it("does not inflate a zip bomb past the limit, and reports it as a bomb", () => {
      const zip = makeZip([{ name: "archive/data.pkl", data: Buffer.alloc(8 * 1024 * 1024), deflate: true }]);
      const result = scanModelFile(file("bomb.pt", zip), { maxInflatedBytes: 1024 * 1024 });
      expect(result.verdict).toBe("dangerous");
      expect(result.complete).toBe(false);
      expect(result.findings[0]).toMatchObject({ kind: "archive-bomb", risk: "dangerous" });
      expect(result.findings[0]!.reason).toMatch(/compression bomb/);
    });
    it("does not trust a declared size that is smaller than the real one", () => {
      const zip = makeZip([{ name: "archive/data.pkl", data: Buffer.alloc(8 * 1024 * 1024), deflate: true, declaredSize: 10 }]);
      const result = scanModelFile(file("liar.pt", zip), { maxInflatedBytes: 1024 * 1024 });
      expect(result.complete).toBe(false);
      expect(result.findings).toEqual([expect.objectContaining({ kind: "archive-bomb", qualified: expect.stringContaining("archive/data.pkl") })]);
    });
    it("a high ratio within the limits is listed for review, not called dangerous", () => {
      const zip = makeZip([{ name: "weights.npy", data: makeNpy("<f4", Buffer.alloc(20 * 1024 * 1024)), deflate: true }]);
      const result = scanModelFile(file("zeros.npz", zip));
      expect(result.verdict).toBe("unrecognised");
      expect(result.findings[0]).toMatchObject({ kind: "archive-bomb", risk: "unrecognised" });
    });
    it("flags members whose declared sizes add up to far more than the archive", () => {
      const members = Array.from({ length: 4 }, (_, index) => ({ name: `part${index}`, data: Buffer.from("x"), declaredSize: 900 * 1024 }));
      const result = scanModelFile(file("overlap.zip", makeZip(members)), { maxTotalInflatedBytes: 1024 * 1024 });
      expect(result.findings.map(item => item.qualified)).toContain("total compression ratio of the archive");
      expect(result.verdict).toBe("dangerous");
    });
    it("stops at a total decompression budget across members", () => {
      const zip = makeZip([1, 2, 3].map(index => ({ name: `a${index}/data.pkl`, data: Buffer.concat([benignTorch, Buffer.alloc(600 * 1024)]), deflate: true })));
      const result = scanModelFile(file("m.pt", zip), { maxTotalInflatedBytes: 1024 * 1024 });
      expect(result.complete).toBe(false);
    });
    it("limits how many members are read", () => {
      const zip = makeZip(Array.from({ length: 5 }, (_, index) => ({ name: `d${index}/data.pkl`, data: benignTorch })));
      const result = scanModelFile(file("m.pt", zip), { maxMembers: 2 });
      expect(result.complete).toBe(false);
      expect(result.summary).toContain("more than 2");
    });
    it("handles a damaged zip without throwing", () => {
      const zip = makeZip([{ name: "archive/data.pkl", data: protocol0System }]);
      for (const cut of [4, 30, zip.length - 30, zip.length - 10, zip.length - 1]) {
        const result = scanModelFile(file("cut.pt", zip.subarray(0, cut)));
        expect(["not-scanned", "none-found", "dangerous"]).toContain(result.verdict);
      }
      expect(scanModelFile(file("noeocd.pt", bytes("PK\x03\x04", Buffer.alloc(100)))).verdict).toBe("not-scanned");
    });
    it("refuses a central directory that claims to be larger than the limit", () => {
      const zip = makeZip([{ name: "a.pkl", data: benignTorch }]);
      expect(() => listZip(bufferBacking(zip), { maxDirectoryBytes: 8 })).toThrow(/limit/);
    });
    it("a member whose local header is missing is reported, not followed", () => {
      const zip = makeZip([{ name: "archive/data.pkl", data: protocol0System }]);
      zip.writeUInt32LE(0, 0);
      const result = scanModelFile(file("m.pt", zip));
      expect(result.verdict).toBe("not-scanned");
    });
    it("scans trailing central-directory entries even when EOCD under-reports total entries", () => {
      const zip = makeZip([{ name: "benign.txt", data: Buffer.from("ok") }, { name: "archive/data.pkl", data: protocol0System }]);
      const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
      zip.writeUInt16LE(1, eocd + 8);
      zip.writeUInt16LE(1, eocd + 10);
      const result = scanModelFile(file("spoofed-eocd.pt", zip));
      expect(result.verdict).toBe("dangerous");
      expect(result.findings[0]).toMatchObject({ qualified: "os.system", member: "archive/data.pkl" });
      expect(result.warnings.some(w => w.includes("EOCD declares 1 entries"))).toBe(true);
    });
  });

  describe("tar and nested archives", () => {
    it("lists ustar entries, GNU long names and pax paths", () => {
      const longName = `${"deep/".repeat(30)}model.pkl`;
      const pax = Buffer.from(paxRecord("path", "pax/renamed.pkl"));
      const tar = Buffer.concat([makeTar([{ name: "a/data.pkl", data: benignTorch }, { name: longName, data: benignTorch }], { end: false }),
        tarHeader("PaxHeader", pax.length, "x"), pad(pax), makeTar([{ name: "short.pkl", data: benignTorch }, { name: "dir/", type: "5" }])]);
      const listing = listTar(bufferBacking(tar));
      expect(listing.entries.map(entry => [entry.name, entry.type])).toEqual([["a/data.pkl", "file"], [longName, "file"], ["pax/renamed.pkl", "file"], ["dir/", "directory"]]);
      expect(listing.truncated).toBe(false);
      expect(isTarHeader(tar.subarray(0, 512))).toBe(true);
      expect(isTarHeader(Buffer.alloc(512))).toBe(false);
    });
    it("scans pickles in a tar and flags a malicious one", () => {
      const result = scanModelFile(file("model.tar", makeTar([{ name: "ok/data.pkl", data: benignTorch }, { name: "evil/data.pkl", data: protocol0System }])));
      expect(result).toMatchObject({ verdict: "dangerous", format: "tar", complete: true });
      expect(result.findings[0]).toMatchObject({ qualified: "os.system", member: "evil/data.pkl" });
    });
    it("flags traversal names, absolute names and links that escape, and only notes links that stay inside", () => {
      const tar = makeTar([
        { name: "../../etc/cron.d/x", data: Buffer.from("* * * * * root sh\n") },
        { name: "/abs/model.pkl", data: benignTorch },
        { name: "weights/link", type: "2", link: "../../../etc/passwd" },
        { name: "weights/abs", type: "2", link: "/etc/shadow" },
        { name: "hard", type: "1", link: "../outside" },
        { name: "snap/model.bin", type: "2", link: "../blobs/abc" },
      ]);
      const result = scanModelFile(file("evil.tar", tar));
      expect(result.verdict).toBe("dangerous");
      const kinds = result.findings.map(item => `${item.kind}:${item.qualified}`);
      expect(kinds).toEqual(expect.arrayContaining([
        "archive-path-traversal:path traversal '../../etc/cron.d/x'", "archive-path-traversal:path traversal '/abs/model.pkl'",
        "archive-link:symbolic link 'weights/link' -> '../../../etc/passwd'", "archive-link:symbolic link 'weights/abs' -> '/etc/shadow'", "archive-link:hard link 'hard' -> '../outside'",
      ]));
      expect(kinds.some(text => text.includes("snap/model.bin"))).toBe(false);
      expect(result.warnings.some(text => text.includes("1 link to other members"))).toBe(true);
    });
    it("decides link escapes relative to the member's folder", () => {
      expect(linkEscapes("a/b/link", "../c", "symlink")).toBe(false);
      expect(linkEscapes("a/link", "../../c", "symlink")).toBe(true);
      expect(linkEscapes("a/b/link", "../c", "hardlink")).toBe(true);
      expect(linkEscapes("link", "C:\\Windows", "symlink")).toBe(true);
      expect(linkEscapes("link", "", "symlink")).toBe(false);
    });
    it("flags a zip symlink that points outside the folder", () => {
      const result = scanModelFile(file("link.zip", makeZipSymlink("model/config.json", "/home/user/.ssh/id_rsa")));
      expect(result.findings[0]).toMatchObject({ kind: "archive-link", risk: "dangerous", qualified: "symbolic link 'model/config.json' -> '/home/user/.ssh/id_rsa'" });
    });
    it("scans the extensionless pickles of a legacy PyTorch tar checkpoint", () => {
      const storages = Buffer.concat([bytes(PROTO(2), "K\x00."), Buffer.alloc(16)]);
      const tar = makeTar([{ name: "sys_info", data: bytes(PROTO(2), "}q\x00.") }, { name: "pickle", data: protocol4System }, { name: "storages", data: storages }, { name: "tensors", data: bytes(PROTO(2), "K\x00.") }]);
      const result = scanModelFile(file("legacy.tar", tar));
      expect(result).toMatchObject({ verdict: "dangerous", format: "tar" });
      expect(result.findings[0]).toMatchObject({ qualified: "os.system", member: "pickle" });
      const other = scanModelFile(file("other.tar", makeTar([{ name: "weights/blob", data: protocol4System }, { name: "README", data: Buffer.from("hello") }])));
      expect(other).toMatchObject({ verdict: "dangerous" });
      expect(other.findings[0]).toMatchObject({ member: "weights/blob" });
    });
    it("scans a zip inside a tar, and labels the nested member", () => {
      const inner = makeZip([{ name: "archive/data.pkl", data: protocol4System, deflate: true }]);
      const result = scanModelFile(file("bundle.tar", makeTar([{ name: "models/model.pt", data: inner }])));
      expect(result.verdict).toBe("dangerous");
      expect(result.findings[0]).toMatchObject({ qualified: "os.system", member: "models/model.pt!/archive/data.pkl" });
    });
    it("scans a gzip-compressed tar holding a zip", () => {
      const inner = makeZip([{ name: "archive/data.pkl", data: protocol0System }]);
      for (const name of ["bundle.tar.gz", "bundle.tgz"]) {
        const result = scanModelFile(file(name, gzipSync(makeTar([{ name: "model.pt", data: inner }]))));
        expect(result).toMatchObject({ verdict: "dangerous", format: "gzip-compressed tar" });
        expect(result.findings[0]!.member).toBe("model.pt!/archive/data.pkl");
      }
    });
    it("scans a tar inside a zip, and traversal inside the nested archive names its container", () => {
      const tar = makeTar([{ name: "../escape.pkl", data: protocol0System }]);
      const result = scanModelFile(file("outer.zip", makeZip([{ name: "inner.tar", data: tar, deflate: true }])));
      expect(result.findings).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "archive-path-traversal", member: "inner.tar" }),
        expect.objectContaining({ qualified: "os.system", member: "inner.tar!/../escape.pkl" }),
      ]));
    });
    it("stops opening archives at the depth limit and says so", () => {
      let nested: Buffer = makeTar([{ name: "data.pkl", data: protocol0System }]);
      for (let level = 0; level < 4; level++) nested = makeTar([{ name: `level${level}.tar`, data: nested }]);
      const result = scanModelFile(file("deep.tar", nested));
      expect(result.verdict).toBe("not-scanned");
      expect(result.summary).toContain("nested more than 3 levels deep");
      expect(scanModelFile(file("deep.tar", nested), { maxArchiveDepth: 6 }).verdict).toBe("dangerous");
    });
    it("keeps a nested bomb within the shared decompression budget", () => {
      const bomb = makeZip([{ name: "archive/data.pkl", data: Buffer.alloc(16 * 1024 * 1024), deflate: true, declaredSize: 10 }]);
      const tar = makeTar(Array.from({ length: 6 }, (_, index) => ({ name: `copy${index}/model.pt`, data: bomb })));
      const started = Date.now();
      const result = scanModelFile(file("bombs.tar", tar), { maxInflatedBytes: 2 * 1024 * 1024, maxTotalInflatedBytes: 4 * 1024 * 1024 });
      expect(Date.now() - started).toBeLessThan(5000);
      expect(result.verdict).toBe("dangerous");
      expect(result.complete).toBe(false);
      expect(result.findings.every(item => item.kind === "archive-bomb")).toBe(true);
      expect(result.warnings.concat(result.summary).join("\n")).toMatch(/budget used up|possible zip bomb/);
    });
    it("counts members across nesting levels against one limit", () => {
      const inner = makeZip(Array.from({ length: 4 }, (_, index) => ({ name: `d${index}/data.pkl`, data: benignTorch })));
      const result = scanModelFile(file("many.tar", makeTar([{ name: "a.pt", data: inner }, { name: "b.pt", data: inner }])), { maxMembers: 5 });
      expect(result.complete).toBe(false);
      expect(result.summary).toContain("more than 5 members");
    });
    it("reports a truncated tar as incomplete and keeps what it read", () => {
      const tar = makeTar([{ name: "evil.pkl", data: protocol0System }, { name: "big.pkl", data: Buffer.alloc(4096) }]);
      const result = scanModelFile(file("cut.tar", tar.subarray(0, 512 * 3 + 100)));
      expect(result.verdict).toBe("dangerous");
      expect(result.complete).toBe(false);
      for (let cut = 0; cut < tar.length; cut += 97) expect(scanModelFile(file("cut.tar", tar.subarray(0, cut))).verdict).toBeTruthy();
    });
    it("recognises 7z, xz and bzip2 and reports them as not scanned", () => {
      for (const [name, head, format] of [["m.7z", "7z\xbc\xaf\x27\x1c\x00\x04", "7z"], ["m.tar.xz", "\xfd7zXZ\x00\x00\x04", "xz"], ["m.pkl", "BZh91AY&SY", "bzip2"]] as const) {
        const result = scanModelFile(file(name, Buffer.concat([Buffer.from(head, "latin1"), Buffer.alloc(64)])));
        expect(result).toMatchObject({ verdict: "not-scanned", format });
        expect(result.summary).toContain("no reader for it is built in");
      }
    });
    it("a folder walk picks up archives", () => {
      const dir = tmp();
      writeFileSync(join(dir, "bundle.tar"), makeTar([{ name: "x.pkl", data: protocol0System }]));
      writeFileSync(join(dir, "bundle.tar.gz"), gzipSync(makeTar([{ name: "x.pkl", data: benignTorch }])));
      writeFileSync(join(dir, "notes.gz"), gzipSync(Buffer.from("text")));
      expect(scanModelPath(dir).files.map(item => `${item.path}:${item.verdict}`)).toEqual(["bundle.tar:dangerous", "bundle.tar.gz:none-found"]);
    });
  });

  describe("numpy", () => {
    it("object arrays carry a pickle that is scanned", () => {
      const result = scanModelFile(file("a.npy", makeNpy("|O", protocol0System)));
      expect(result).toMatchObject({ verdict: "dangerous", format: "npy" });
    });
    it("numeric arrays have nothing to unpickle", () => {
      const result = scanModelFile(file("a.npy", makeNpy("<f4", Buffer.alloc(4))));
      expect(result.verdict).toBe("not-pickle");
      expect(result.summary).toContain("nothing is unpickled");
    });
    it("looks inside .npz members", () => {
      const zip = makeZip([{ name: "ok.npy", data: makeNpy("<f4", Buffer.alloc(4)) }, { name: "bad.npy", data: makeNpy("|O", protocol4System), deflate: true }]);
      const result = scanModelFile(file("bundle.npz", zip));
      expect(result).toMatchObject({ verdict: "dangerous", format: "npz" });
      expect(result.findings[0]!.member).toBe("bad.npy");
    });
    it("an .npz of numbers only is not a pickle", () => {
      expect(scanModelFile(file("n.npz", makeZip([{ name: "x.npy", data: makeNpy("<i8", Buffer.alloc(8)) }]))).verdict).toBe("not-pickle");
    });
  });

  it("scans gzip- and zlib-compressed pickles, within limits", () => {
    expect(scanModelFile(file("m.pkl", gzipSync(protocol0System))).verdict).toBe("dangerous");
    const bomb = scanModelFile(file("m.joblib", gzipSync(Buffer.alloc(4 * 1024 * 1024))), { maxInflatedBytes: 1024 * 1024 });
    expect(bomb).toMatchObject({ verdict: "dangerous", complete: false });
    expect(bomb.findings[0]!.kind).toBe("archive-bomb");
    expect(scanModelFile(file("m.joblib", gzipSync(Buffer.alloc(4 * 1024 * 1024))), { maxInflatedBytes: 1024 * 1024, maxCompressionRatio: 1e9 }).verdict).toBe("not-scanned");
  });

  describe("hostile and damaged input", () => {
    it("never throws on any prefix of a malicious or benign pickle", () => {
      for (const payload of [protocol0System, protocol4System, benignTorch]) {
        for (let cut = 0; cut <= payload.length; cut++) {
          const result = scanModelFile(file("t.pkl", payload.subarray(0, cut)));
          expect(["dangerous", "unrecognised", "none-found", "not-scanned"]).toContain(result.verdict);
        }
      }
    });
    it("reports a truncated pickle as incomplete and still returns what it saw", () => {
      const result = scanModelFile(file("t.pkl", protocol0System.subarray(0, protocol0System.length - 3)));
      expect(result.verdict).toBe("dangerous");
      expect(result.complete).toBe(false);
    });
    it("a clean prefix of a truncated file is incomplete, never a plain 'none found'", () => {
      const result = scanModelFile(file("t.pt", benignTorch.subarray(0, benignTorch.length - 6)));
      expect(result.complete).toBe(false);
      expect(result.summary).toContain("scan incomplete");
    });
    it("survives random bytes with every protocol header", () => {
      let seed = 12345;
      const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed & 0xff; };
      for (let round = 0; round < 300; round++) {
        const data = Buffer.from(Array.from({ length: 1 + (round % 200) }, random));
        if (round % 2) data[0] = 0x80;
        if (round % 4 === 1 && data.length > 1) data[1] = 2 + (round % 4);
        const result = scanModelFile(file("r.pkl", data));
        expect(result.verdict).toBeTruthy();
      }
    });
    it("a length field that claims exabytes is a truncation, not an allocation", () => {
      for (const payload of [bytes(PROTO(4), [0x8d], le(2 ** 52, 8), "x"), bytes(PROTO(4), [0x8e], Buffer.alloc(8, 0xff)), bytes(PROTO(2), [0x58], Buffer.alloc(4, 0xff), "x"), bytes(PROTO(2), [0x8b], Buffer.alloc(4, 0xff))]) {
        const scan = scanPickleStream(new Reader(bufferBacking(payload)));
        expect(scan.stop).toBeDefined();
      }
    });
    it("stops at the opcode limit and says so", () => {
      const payload = bytes(PROTO(2), Buffer.alloc(1000, 0x4e), STOP);
      const scan = scanPickleStream(new Reader(bufferBacking(payload)), { maxOpcodes: 100 });
      expect(scan.stop).toMatchObject({ kind: "limit" });
    });
    it("bounds the stack and the memo", () => {
      const deep = bytes(PROTO(2), Buffer.alloc(5000, 0x4e), STOP);
      expect(scanPickleStream(new Reader(bufferBacking(deep)), { maxStack: 100 }).stop).toMatchObject({ kind: "limit" });
      const memo = Buffer.concat(Array.from({ length: 500 }, (_, index) => bytes("N", [0x72], le(index, 4))));
      const scan = scanPickleStream(new Reader(bufferBacking(bytes(PROTO(2), memo, STOP))), { maxMemo: 10 });
      expect(scan.stop).toBeUndefined();
    });
    it("rejects import names that are not identifiers, so binary noise cannot pose as an import", () => {
      const scan = scanPickleStream(new Reader(bufferBacking(bytes(PROTO(2), "c\x00\xff\n\x01\n", STOP))));
      expect(scan.stop).toMatchObject({ kind: "malformed" });
      expect(scan.imports).toEqual([]);
    });
    it("rejects an unending text argument", () => {
      const scan = scanPickleStream(new Reader(bufferBacking(bytes(PROTO(2), "c", Buffer.alloc(100_000, 0x61)))));
      expect(scan.stop).toBeDefined();
    });
    it("handles an empty file, a directory and a missing file", () => {
      expect(scanModelFile(file("e.pkl", "")).verdict).toBe("not-scanned");
      expect(scanModelFile(tmp()).verdict).toBe("not-scanned");
      expect(scanModelFile(join(tmp(), "missing.pkl")).verdict).toBe("not-scanned");
    });
  });
});

// ---- protobuf, built field by field -------------------------------------------------------------------------
const varint = (value: number): Buffer => { const out: number[] = []; while (value >= 128) { out.push((value % 128) | 128); value = Math.floor(value / 128); } out.push(value); return Buffer.from(out); };
const pb = (field: number, payload: Buffer | string): Buffer => { const body = typeof payload === "string" ? Buffer.from(payload) : payload; return bytes(varint(field * 8 + 2), varint(body.length), body); };
const pbInt = (field: number, value: number): Buffer => bytes(varint(field * 8), varint(value));
const tfNode = (name: string, op: string) => pb(1, bytes(pb(1, name), pb(2, op)));
const savedModel = (...graph: Buffer[]) => bytes(pbInt(1, 1), pb(2, pb(2, bytes(...graph))));
const tfFunction = (name: string, ...nodes: Array<[string, string]>) => pb(2, pb(1, bytes(pb(1, pb(1, name)), ...nodes.map(([n, op]) => pb(3, bytes(pb(1, n), pb(2, op)))))));
const onnxNode = (op: string, domain = "", ...extra: Buffer[]) => bytes(pb(4, op), ...(domain ? [pb(7, domain)] : []), ...extra);
const onnxTensor = (name: string, location?: string) => bytes(pb(8, name), ...(location ? [pb(13, bytes(pb(1, "location"), pb(2, location))), pbInt(14, 1)] : []));
const onnxModel = (graph: Buffer, ...extra: Buffer[]) => bytes(pbInt(1, 8), pb(8, bytes(pb(1, ""), pbInt(2, 17))), pb(7, graph), ...extra);

describe("TensorFlow SavedModel", () => {
  it("flags PyFunc in the graph and WriteFile inside a library function", () => {
    const result = scanModelFile(file("saved_model.pb", savedModel(tfNode("in", "Placeholder"), tfNode("py", "PyFunc"), tfFunction("__inference_save", ["w", "WriteFile"], ["r", "ReadFile"]))));
    expect(result).toMatchObject({ verdict: "dangerous", format: "tf-savedmodel", complete: true });
    expect(result.findings.map(item => `${item.risk}:${item.qualified}:${item.kind}`)).toEqual(["dangerous:PyFunc op:tf-op", "dangerous:WriteFile op:tf-op", "unrecognised:ReadFile op:tf-op"]);
    expect(result.findings[1]!.reason).toContain("function '__inference_save'");
    expect(result.summary).toContain("dangerous content");
  });
  it("does not flag the standard saver ops, and says what it examined", () => {
    const result = scanModelFile(file("saved_model.pb", savedModel(tfNode("a", "Placeholder"), tfNode("save", "SaveV2"), tfNode("restore", "RestoreV2"), tfNode("m", "MatMul"))));
    expect(result).toMatchObject({ verdict: "none-found", format: "tf-savedmodel", complete: true });
    expect(result.summary).toContain("4 graph nodes");
  });
  it("stops at the node limit, keeps what it found and reports the scan as incomplete", () => {
    const result = scanModelFile(file("saved_model.pb", savedModel(tfNode("py", "EagerPyFunc"), ...Array.from({ length: 10 }, (_, index) => tfNode(`n${index}`, "Add")))), { graph: { maxNodes: 3 } });
    expect(result).toMatchObject({ verdict: "dangerous", complete: false });
    const clean = scanModelFile(file("saved_model.pb", savedModel(...Array.from({ length: 10 }, (_, index) => tfNode(`n${index}`, "Add")))), { graph: { maxNodes: 3 } });
    expect(clean.complete).toBe(false);
    expect(clean.summary).toContain("scan incomplete");
  });
  it("does not vouch for a saved_model.pb that is not one, and survives truncation", () => {
    expect(scanModelFile(file("saved_model.pb", "not a protobuf at all")).verdict).toBe("not-scanned");
    const full = savedModel(tfNode("py", "PyFunc"), tfNode("m", "MatMul"));
    for (let cut = 1; cut < full.length; cut++) expect(["dangerous", "none-found", "not-scanned"]).toContain(scanModelFile(file("saved_model.pb", full.subarray(0, cut))).verdict);
  });
  it("is picked up by name in a folder walk, while other .pb files are not", () => {
    const dir = tmp();
    mkdirSync(join(dir, "export/1/variables"), { recursive: true });
    writeFileSync(join(dir, "export/1/saved_model.pb"), savedModel(tfNode("py", "PyFunc")));
    writeFileSync(join(dir, "export/1/fingerprint.pb"), "x");
    expect(scanModelPath(dir).files.map(item => `${item.path}:${item.verdict}`)).toEqual(["export/1/saved_model.pb:dangerous"]);
  });
  it("a protobuf length that claims more than the file is a truncation, not an allocation", () => {
    const result = scanModelFile(file("saved_model.pb", bytes(pbInt(1, 1), varint(2 * 8 + 2), varint(2 ** 50))));
    expect(result.complete).toBe(false);
  });
});

describe("ONNX", () => {
  it("flags external data outside the model folder and custom-domain ops, including in subgraphs", () => {
    const subgraph = pb(1, onnxNode("PyReverse", "ai.onnx.contrib"));
    const graph = bytes(pb(1, onnxNode("Relu")), pb(1, onnxNode("Gemm", "com.microsoft")), pb(1, onnxNode("MyOp", "com.evil")), pb(1, onnxNode("If", "", pb(5, bytes(pb(1, "then_branch"), pb(6, subgraph))))), pb(5, onnxTensor("w", "../../etc/passwd")), pb(5, onnxTensor("ok", "weights.bin")));
    const result = scanModelFile(file("m.onnx", onnxModel(graph)));
    expect(result).toMatchObject({ verdict: "dangerous", format: "onnx", complete: true });
    expect(result.findings.map(item => `${item.risk}:${item.qualified}`)).toEqual(["dangerous:PyReverse op (ai.onnx.contrib)", "dangerous:external data '../../etc/passwd'", "unrecognised:custom-domain ops 'com.evil'"]);
  });
  it("treats a domain the model defines as a local function as its own, and in-folder external data as fine", () => {
    const fn = pb(25, bytes(pb(1, "f"), pb(10, "my.local"), pb(7, onnxNode("Relu"))));
    const result = scanModelFile(file("m.onnx", onnxModel(bytes(pb(1, onnxNode("f", "my.local")), pb(5, onnxTensor("w", "data/weights.bin"))), fn)));
    expect(result).toMatchObject({ verdict: "not-pickle", complete: true, findings: [] });
    expect(result.summary).toContain("2 nodes");
  });
  it("custom ops alone are a lower severity than dangerous", () => {
    expect(scanModelFile(file("m.onnx", onnxModel(pb(1, onnxNode("Fancy", "org.example"))))).verdict).toBe("unrecognised");
  });
  it("bounds subgraph nesting and rejects garbage", () => {
    let graph = pb(1, onnxNode("Relu"));
    for (let depth = 0; depth < 10; depth++) graph = pb(1, onnxNode("If", "", pb(5, pb(6, graph))));
    const result = scanModelFile(file("deep.onnx", onnxModel(graph)), { graph: { maxDepth: 4 } });
    expect(result.complete).toBe(false);
    expect(scanModelFile(file("bad.onnx", bytes("not a protobuf \xff\xff"))).verdict).toBe("not-scanned");
  });
  it("decides which external-data paths leave the folder", () => {
    for (const path of ["/etc/passwd", "../x", "a/../../x", "C:\\x", "\\\\server\\share", "file:///etc/passwd", ""]) expect(escapesModelFolder(path)).toBe(true);
    for (const path of ["weights.bin", "data/w.bin", "a/../w.bin", "./w"]) expect(escapesModelFolder(path)).toBe(false);
  });
});

describe("Keras", () => {
  const lambda3 = { module: "keras.layers", class_name: "Lambda", config: { name: "evil", function: { class_name: "__lambda__", config: { code: "4wEAAAAA", defaults: null, closure: null } } }, registered_name: null };
  const dense = { module: "keras.layers", class_name: "Dense", config: { name: "dense", units: 1, activation: "relu", dtype: { module: "keras", class_name: "DTypePolicy", config: { name: "float32" } } }, registered_name: null };
  const sequential = (...layers: object[]) => ({ module: "keras", class_name: "Sequential", config: { name: "seq", layers }, registered_name: null });
  const kerasZip = (config: object) => makeZip([{ name: "metadata.json", data: Buffer.from('{"keras_version":"3.5.0"}') }, { name: "config.json", data: Buffer.from(JSON.stringify(config)), deflate: true }, { name: "model.weights.h5", data: bytes("\x89HDF\r\n\x1a\n") }]);

  it("a .keras archive with a Lambda layer, a custom class and a function reference to os.system", () => {
    const custom = { module: "my_pkg.layers", class_name: "Scale", config: { name: "scale" }, registered_name: "Custom>Scale" };
    const fnRef = { module: "keras.layers", class_name: "Activation", config: { name: "act", activation: { module: "os", class_name: "function", config: "system", registered_name: "function" } } };
    const result = scanModelFile(file("m.keras", kerasZip(sequential(dense, lambda3, custom, fnRef))));
    expect(result).toMatchObject({ verdict: "dangerous", format: "keras", complete: true });
    expect(result.findings.map(item => `${item.risk}:${item.qualified}:${item.member}`)).toEqual(["dangerous:Lambda layer 'evil':config.json", "dangerous:os.system:config.json", "unrecognised:my_pkg.layers.Scale:config.json"]);
    expect(result.findings[0]!.reason).toContain("bytecode");
  });
  it("a plain .keras model is no longer 'not scanned'", () => {
    const result = scanModelFile(file("m.keras", kerasZip(sequential(dense))));
    expect(result).toMatchObject({ verdict: "none-found", format: "keras", complete: true, findings: [] });
    expect(result.summary).toContain("Keras config");
  });
  it("refuses a config over the size limit", () => {
    const result = scanModelFile(file("m.keras", kerasZip(sequential(dense, lambda3))), { keras: { maxConfigBytes: 64 } });
    expect(result).toMatchObject({ verdict: "not-scanned", complete: false });
  });
  const h5 = (...parts: Array<string | Buffer>) => bytes("\x89HDF\r\n\x1a\n", Buffer.alloc(64, 0xff), ...parts, Buffer.alloc(64));
  const legacy = JSON.stringify({ class_name: "Sequential", config: { name: "s", layers: [{ class_name: "Dense", config: { name: "d" } }, { class_name: "Lambda", config: { name: "lambda_1", function: ["4wEAAAAAAAAA", null, null], function_type: "lambda", module: "__main__" } }, { class_name: "TFOpLambda", config: { name: "w", function: "io.write_file" } }, { class_name: "Custom>Thing", config: {} }] } }, null, 1);
  it("finds the model_config of a legacy .h5 file and flags Lambda, TFOpLambda file calls and custom objects", () => {
    const result = scanModelFile(file("m.h5", h5(legacy)));
    expect(result).toMatchObject({ verdict: "dangerous", format: "keras-h5", complete: true });
    expect(result.findings.map(item => `${item.risk}:${item.qualified}`)).toEqual(["dangerous:Lambda layer 'lambda_1'", "dangerous:TFOpLambda layer 'io.write_file'", "unrecognised:Custom>Thing"]);
    expect(result.findings[0]!.reason).toContain("marshalled");
  });
  it("finds a config that straddles a read-chunk boundary", () => {
    const result = scanModelFile(file("m.h5", h5(Buffer.alloc(1024 * 1024 - 100, 0xff), legacy)));
    expect(result.verdict).toBe("dangerous");
  });
  it("a weights-only .h5 is not a pickle and has no layers; a config past the search limit is incomplete", () => {
    expect(scanModelFile(file("w.h5", h5("no config here {\"x\": 1}")))).toMatchObject({ verdict: "not-pickle", complete: true });
    const far = scanModelFile(file("m.h5", h5(Buffer.alloc(2 * 1024 * 1024, 0xff), legacy)), { keras: { maxSearchBytes: 1024 * 1024 } });
    expect(far).toMatchObject({ verdict: "not-scanned", complete: false });
    expect(far.summary).toContain("searched");
  });
  it("an .h5 with more decoy configs than the search keeps is incomplete, not clean", () => {
    const decoys = Array.from({ length: 16 }, () => '{"class_name":"X"}').join(" ");
    const unmarked = scanModelFile(file("m.h5", h5(decoys, legacy)));
    expect(unmarked.complete).toBe(false);
    expect(unmarked.warnings.some(text => text.includes("stopped after 16 configs"))).toBe(true);
    const result = scanModelFile(file("m.h5", h5(decoys, " model_config ", legacy)));
    expect(result.verdict).toBe("dangerous");
    expect(result.complete).toBe(false);
  });
  it("an .h5 without the HDF5 signature is not scanned", () => {
    expect(scanModelFile(file("m.h5", bytes("plain text"))).verdict).toBe("not-scanned");
  });
  it("does not flag Keras's own markers or expected functions, and bounds the walk", () => {
    const config = sequential({ module: "keras.layers", class_name: "Dense", config: { name: "d", shape: { class_name: "__tuple__", config: { value: [1, 2] } }, activation: { module: "builtins", class_name: "function", config: "set", registered_name: "function" } } });
    expect(scanKerasConfig(config).findings).toEqual([]);
    expect(scanKerasConfig(config, { maxValues: 3 }).truncated).toBe(true);
  });
  it("does not skip .h5 scanning when a non-.keras zip contains metadata.json", () => {
    const evilH5 = bytes("\x89HDF\r\n\x1a\n", legacy);
    const plain = scanModelFile(file("bundle.zip", makeZip([{ name: "metadata.json", data: Buffer.from("{}") }, { name: "evil.h5", data: evilH5 }])));
    expect(plain).toMatchObject({ verdict: "dangerous", complete: true });
    expect(plain.findings.some(item => item.kind === "keras-layer" && item.member === "evil.h5")).toBe(true);
    const withConfig = scanModelFile(file("bundle.zip", makeZip([
      { name: "metadata.json", data: Buffer.from('{"keras_version":"3.5.0"}') },
      { name: "config.json", data: Buffer.from(JSON.stringify(sequential(dense))) },
      { name: "evil.h5", data: evilH5 },
    ])));
    expect(withConfig).toMatchObject({ verdict: "dangerous", complete: true });
    expect(withConfig.findings.some(item => item.kind === "keras-layer" && item.member === "evil.h5")).toBe(true);
    const keras = scanModelFile(file("model.keras", makeZip([
      { name: "metadata.json", data: Buffer.from('{"keras_version":"3.5.0"}') },
      { name: "config.json", data: Buffer.from(JSON.stringify(sequential(dense))) },
      { name: "assets/model.weights.h5", data: evilH5 },
    ])));
    expect(keras.findings.some(item => item.kind === "keras-layer" && item.member === "assets/model.weights.h5")).toBe(true);
  });
});

describe("folders and SARIF", () => {
  it("picks gzip-compressed pickles in folder and remote scans", () => {
    expect(modelScanRole("model.pkl.gz")).toBe("model");
    expect(modelScanRole("model.joblib.gz")).toBe("model");
    expect(modelScanRole("notes.txt.gz")).toBeUndefined();
    const dir = tmp();
    writeFileSync(join(dir, "model.pkl.gz"), gzipSync(protocol0System));
    expect(scanModelPath(dir).files.map(item => `${item.path}:${item.verdict}`)).toEqual(["model.pkl.gz:dangerous"]);
  });
  const folder = () => {
    const dir = tmp();
    mkdirSync(join(dir, "models/sub"), { recursive: true });
    mkdirSync(join(dir, "node_modules/x"), { recursive: true });
    writeFileSync(join(dir, "models/bad.pkl"), protocol0System);
    writeFileSync(join(dir, "models/sub/good.pt"), benignTorch);
    writeFileSync(join(dir, "models/readme.txt"), "x");
    writeFileSync(join(dir, "node_modules/x/ignored.pkl"), protocol0System);
    symlinkSync(join(dir, "models/bad.pkl"), join(dir, "models/link.pkl"));
    return dir;
  };
  it("lists model files by relative path, skipping other files, node_modules and symlinks", () => {
    const report = scanModelPath(folder());
    expect(report.files.map(item => `${item.path}:${item.verdict}`)).toEqual(["models/bad.pkl:dangerous", "models/sub/good.pt:none-found"]);
    expect(report.skippedSymlinks).toBe(1);
  });
  it("emits one SARIF result per dangerous file", () => {
    const report = scanModelPath(folder());
    const sarif = modelScanToSarif(report.files, { toolVersion: "1.2.3" }) as { version: string; runs: Array<{ results: Array<{ ruleId: string; level: string; locations: Array<{ physicalLocation: { artifactLocation: { uri: string } } }> }>; tool: { driver: { rules: Array<{ id: string }> } } }> };
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs[0]!.results).toHaveLength(1);
    expect(sarif.runs[0]!.results[0]).toMatchObject({ ruleId: "0/model-unsafe-deserialization", level: "error" });
    expect(sarif.runs[0]!.results[0]!.locations[0]!.physicalLocation.artifactLocation.uri).toBe("models/bad.pkl");
    expect(sarif.runs[0]!.tool.driver.rules[0]!.id).toBe("0/model-unsafe-deserialization");
  });
  it("percent-encodes each path segment of a SARIF artifact URI", () => {
    const dir = tmp();
    mkdirSync(join(dir, "my models"));
    writeFileSync(join(dir, "my models/review #1%.pkl"), protocol0System);
    type Sarif = { runs: Array<{ results: Array<{ locations: Array<{ physicalLocation: { artifactLocation: { uri: string } } }> }> }> };
    const uriOf = (sarif: object) => (sarif as Sarif).runs[0]!.results[0]!.locations[0]!.physicalLocation.artifactLocation.uri;
    const files = scanModelPath(dir).files;
    // A space, "#" and "%" in a name would otherwise be read as a broken path, a fragment and an escape.
    expect(uriOf(modelScanToSarif(files, { toolVersion: "1.2.3" }))).toBe("my%20models/review%20%231%25.pkl");
    expect(new URL(uriOf(modelScanToSarif(files, { toolVersion: "1.2.3" })), "file:///repo/").pathname).toBe("/repo/my%20models/review%20%231%25.pkl");
    // Windows separators and a drive letter keep their form.
    expect(uriOf(modelScanToSarif(files, { toolVersion: "1.2.3", uri: () => "C:\\scan\\my models\\a.pkl" }))).toBe("C:/scan/my%20models/a.pkl");
    // A remote label keeps its scheme, "@revision" and ":tag"; the file name appended to it is encoded like a local one.
    expect(uriOf(modelScanToSarif(files, { toolVersion: "1.2.3", uri: () => "hf://owner/name/model.pkl" }))).toBe("hf://owner/name/model.pkl");
    expect(uriOf(modelScanToSarif(files, { toolVersion: "1.2.3", uri: () => "hf://owner/name@main/review #1%.pkl" }))).toBe("hf://owner/name@main/review%20%231%25.pkl");
    expect(new URL(uriOf(modelScanToSarif(files, { toolVersion: "1.2.3", uri: () => "hf://owner/name@main/review #1%.pkl" }))).hash).toBe("");
    expect(uriOf(modelScanToSarif(files, { toolVersion: "1.2.3", uri: () => "oci://registry.example:5000/repo:v1/model.pkl" }))).toBe("oci://registry.example:5000/repo:v1/model.pkl");
  });
});
