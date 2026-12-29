import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cveTags, modelScanToSarif, scanMetadataText, scanModelFile, scanModelPath, scanSkopsSchema, suspiciousUrl } from "./index.js";

// Fixture credentials are assembled at run time so the repository holds no complete token-shaped string.
const GITHUB = `ghp_${"a1B2c3D4e5".repeat(4)}`;
const HF = `hf_${"Qw3rTy9uIo".repeat(4)}`;
const AWS = `AKIA${"ABCDEFGH23456789"}`;
const ENTROPY = "q8Z3vK1mX7pR2tY9wL4nB6cD0fG5hJ";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })));
const tmp = (): string => { const dir = mkdtempSync(join(tmpdir(), "0-metadata-")); dirs.push(dir); return dir; };

/** A stored (uncompressed) zip; enough for a skops file. */
function storedZip(members: Array<{ name: string; data: Buffer }>): Buffer {
  const u16 = (value: number): Buffer => { const out = Buffer.alloc(2); out.writeUInt16LE(value); return out; };
  const u32 = (value: number): Buffer => { const out = Buffer.alloc(4); out.writeUInt32LE(value); return out; };
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const member of members) {
    const name = Buffer.from(member.name);
    const local = Buffer.concat([u32(0x04034b50), u16(20), u16(0), u16(0), u32(0), u32(0), u32(member.data.length), u32(member.data.length), u16(name.length), u16(0), name, member.data]);
    central.push(Buffer.concat([u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u32(0), u32(0), u32(member.data.length), u32(member.data.length), u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset), name]));
    locals.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(central);
  return Buffer.concat([...locals, directory, u32(0x06054b50), u16(0), u16(0), u16(members.length), u16(members.length), u32(directory.length), u32(offset), u16(0)]);
}

describe("metadata text", () => {
  it("finds provider-shaped keys anywhere and secret-named values, and never prints them", () => {
    const text = [
      "# My model",
      `Download with HF_TOKEN=${HF} or ask me.`,
      `{"api_key": "${ENTROPY}", "bos_token": "<|begin_of_text|>", "pad_token_id": 128001, "max_new_tokens": 4096}`,
      `aws_access_key_id: ${AWS}`,
      `github: ${GITHUB}`,
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "db: postgres://admin:hunter2secret@db.internal/models",
    ].join("\n");
    const scan = scanMetadataText(text, "README.md");
    const secrets = scan.findings.filter(item => item.kind === "metadata-secret");
    expect(secrets.map(item => item.name).sort()).toEqual(["AWS access key id", "GitHub token", "Hugging Face token", "credentials in a URL", "private key", "secret in 'api_key'"]);
    const all = JSON.stringify(scan.findings);
    for (const value of [GITHUB, HF, AWS, ENTROPY, "hunter2secret"]) expect(all).not.toContain(value);
    expect(secrets.find(item => item.name === "GitHub token")!.qualified).toMatch(/line 5 of README\.md \(ghp_\.\.\. \(44 characters\)\)/);
    expect(secrets.every(item => item.risk === "dangerous")).toBe(true);
  });
  it("leaves special tokens, ids, references and placeholders alone", () => {
    const text = JSON.stringify({ eos_token: "</s>", unk_token: "<unk>", token: "${HF_TOKEN}", api_key: "your-api-key-here", auth_token: "changeme", vocab_size: 32000, torch_dtype: "bfloat16" }, null, 2);
    expect(scanMetadataText(text, "config.json").findings).toEqual([]);
    // replit/replit-code-v1-3b's config.json names its tokenizer's repository; "tokenizer" is not "token".
    const tokenizer = JSON.stringify({ tokenizer_name: "replit/replit-code-v1-3b", tokenizer_name_or_path: "mistralai/Mistral-7B-v0.1" }, null, 2);
    expect(scanMetadataText(tokenizer, "config.json").findings).toEqual([]);
    const secret = JSON.stringify({ tokenizer_api_key: "Zx9Qw3Er7Ty1Ui5Op2As8Df4Gh6Jk0L" }, null, 2);
    expect(scanMetadataText(secret, "config.json").findings.map(finding => finding.name)).toEqual(["secret in 'tokenizer_api_key'"]);
  });
  it("flags paste sites, tunnels, request catchers, webhooks, bare IPs and plain-HTTP downloads, not ordinary links", () => {
    expect(suspiciousUrl("https://pastebin.com/raw/abc")).toMatch(/paste/);
    expect(suspiciousUrl("https://abc.ngrok-free.app/x")).toMatch(/tunnel/);
    expect(suspiciousUrl("https://x.webhook.site/")).toMatch(/request catcher/);
    expect(suspiciousUrl("https://discord.com/api/webhooks/1/abc")).toMatch(/Discord webhook/);
    expect(suspiciousUrl("http://203.0.113.7/payload")).toMatch(/IP address/);
    // Serving examples in model cards (vLLM, llama.cpp) call the model on this machine.
    for (const local of ["http://0.0.0.0:8000/v1", "http://0:8080/", "http://127.0.1.1:5000/v1", "http://127.1/x", "http://[::]:8000/v1", "http://localhost:8000/v1"]) expect(suspiciousUrl(local)).toBeUndefined();
    expect(suspiciousUrl("http://0.0.0.1/payload")).toMatch(/IP address/);
    expect(suspiciousUrl("http://128.0.0.1/payload")).toMatch(/IP address/);
    expect(suspiciousUrl("http://example.org/model.pkl")).toMatch(/without TLS/);
    expect(suspiciousUrl("https://xn--hggingface-7lb.co/model")).toMatch(/punycode/);
    expect(suspiciousUrl("https://huggingface.co/meta-llama/Llama-3.1-8B")).toBeUndefined();
    expect(suspiciousUrl("https://arxiv.org/abs/2307.09288")).toBeUndefined();
    expect(suspiciousUrl("http://localhost:8080/v1")).toBeUndefined();
    const scan = scanMetadataText("See https://pastebin.com/raw/abc?k=secret for the loader.", "README.md");
    expect(scan.findings).toEqual([expect.objectContaining({ kind: "metadata-url", risk: "unrecognised", qualified: "URL https://pastebin.com/raw/abc?... on line 1 of README.md" })]);
  });
  it("reports blocklist patterns case-insensitively", () => {
    const scan = scanMetadataText("base_model: Evil-Org/Backdoored-7B\n", "README.md", { blocklist: ["backdoored", "unused"] });
    expect(scan.findings).toEqual([expect.objectContaining({ kind: "metadata-blocklist", risk: "dangerous", qualified: "blocklist pattern 'backdoored' on line 1 of README.md" })]);
  });
  it("flags a skops model card whose model_file is a pickle (CVE-2025-54886)", () => {
    const card = "---\nlibrary_name: sklearn\ntags:\n- skops\nmodel_format: pickle\nmodel_file: model.pkl\n---\n# Model\n";
    const [finding] = scanMetadataText(card, "README.md").findings;
    expect(finding).toMatchObject({ kind: "metadata-card", module: "skops", qualified: "model_file 'model.pkl' on line 6 of README.md" });
    expect(cveTags(finding!, { format: "model-card", path: "README.md" })).toEqual(["CVE-2025-54886"]);
    expect(scanMetadataText(card.replace("model.pkl", "model.skops"), "README.md").findings).toEqual([]);
  });
  it("stops at the finding limit and says so", () => {
    const text = Array.from({ length: 20 }, (_, index) => `link https://pastebin.com/raw/${index}`).join("\n");
    const scan = scanMetadataText(text, "README.md", { limits: { maxFindings: 5 } });
    expect(scan.findings).toHaveLength(5);
    expect(scan.truncated).toBe(true);
  });
});

describe("skops schema", () => {
  const schema = (extra: object[]): object => ({
    __class__: "Pipeline", __module__: "sklearn.pipeline", __loader__: "ObjectNode", _skops_version: "0.11.0", protocol: 1,
    content: { steps: { __class__: "list", __module__: "builtins", __loader__: "ListNode", content: extra } },
  });
  it("tags OperatorFuncNode and MethodNode and classifies imported functions", () => {
    const scan = scanSkopsSchema(schema([
      { __class__: "methodcaller", __module__: "operator", __loader__: "OperatorFuncNode", content: { attr: "system" } },
      { __class__: "method", __module__: "builtins", __loader__: "MethodNode", content: {} },
      { __class__: "function", __module__: "builtins", __loader__: "FunctionNode", content: { module_path: "os", function: "system" } },
      { __class__: "StandardScaler", __module__: "sklearn.preprocessing._data", __loader__: "ObjectNode", content: {} },
    ]));
    expect(scan.version).toBe("0.11.0");
    expect(scan.findings.map(item => `${item.risk}:${item.qualified}`).sort()).toEqual(["dangerous:operator.methodcaller", "dangerous:os.system", "dangerous:skops OperatorFuncNode", "unrecognised:skops MethodNode"]);
    const tags = scan.findings.flatMap(item => cveTags(item, { format: "skops", path: "m.skops" }));
    expect(tags.sort()).toEqual(["CVE-2025-54412", "CVE-2025-54413"]);
  });
  it("finds nothing in a plain scikit-learn schema", () => {
    expect(scanSkopsSchema(schema([{ __class__: "LogisticRegression", __module__: "sklearn.linear_model._logistic", __loader__: "ObjectNode", content: {} }])).findings).toEqual([]);
  });
  it("continues scanning sibling subtrees when one branch exceeds maxDepth", () => {
    let deep: Record<string, unknown> = { x: 1 };
    for (let i = 0; i < 10; i++) deep = { nested: deep };
    const scan = scanSkopsSchema({
      _skops_version: "0.11.0",
      evil: { __module__: "os", __class__: "system" },
      deep,
    }, { maxDepth: 4 });
    expect(scan.truncated).toBe(true);
    expect(scan.findings.map(item => item.qualified)).toEqual(["os.system"]);
  });
});

describe("model folder scan with metadata", () => {
  function modelFolder(): string {
    const dir = tmp();
    mkdirSync(join(dir, "model"));
    mkdirSync(join(dir, "docs"));
    const skops = storedZip([{ name: "schema.json", data: Buffer.from(JSON.stringify({ __class__: "Pipeline", __module__: "sklearn.pipeline", __loader__: "ObjectNode", _skops_version: "0.10.0", content: { f: { __class__: "attrgetter", __module__: "operator", __loader__: "OperatorFuncNode", content: {} } } })) }]);
    writeFileSync(join(dir, "model/model.skops"), skops);
    writeFileSync(join(dir, "model/config.json"), JSON.stringify({ model_type: "llama", hub_token: GITHUB, notes: "mirror at https://abc.trycloudflare.com/weights" }));
    writeFileSync(join(dir, "model/README.md"), "# Model\n\nFine-tune of Evil-Org/Backdoored-7B.\n");
    writeFileSync(join(dir, "model/train.yaml"), "lr: 0.001\n");
    writeFileSync(join(dir, "docs/README.md"), `A repository README next to no model: ${GITHUB}\n`);
    return dir;
  }
  it("reads configs, cards and YAML only in folders that hold a model, redacts secrets and reports blocklist hits", () => {
    const report = scanModelPath(modelFolder(), { blocklist: ["backdoored"] });
    expect(report.files.map(item => `${item.path}:${item.format}:${item.verdict}`)).toEqual([
      "model/README.md:model-card:dangerous",
      "model/config.json:model-config:dangerous",
      "model/model.skops:skops:dangerous",
      "model/train.yaml:yaml:not-pickle",
    ]);
    const [card, config] = report.files;
    expect(card!.findings).toEqual([expect.objectContaining({ kind: "metadata-blocklist" })]);
    expect(card!.summary).toContain("it matches the blocklist");
    expect(config!.findings.map(item => item.kind)).toEqual(["metadata-secret", "metadata-url"]);
    expect(config!.summary).toContain("a credential ships with the model");
    expect(JSON.stringify(report)).not.toContain(GITHUB);
  });
  it("matches the blocklist against file names inside the folder", () => {
    const dir = tmp();
    mkdirSync(join(dir, "backdoored-llm"));
    writeFileSync(join(dir, "backdoored-llm/model.safetensors"), Buffer.concat([Buffer.from([2, 0, 0, 0, 0, 0, 0, 0]), Buffer.from("{}")]));
    const [result] = scanModelPath(dir, { blocklist: ["BACKDOORED"] }).files;
    expect(result!.verdict).toBe("dangerous");
    expect(result!.findings[0]!.qualified).toBe("blocklist pattern 'BACKDOORED' in the name 'backdoored-llm/model.safetensors'");
  });
  it("can be turned off", () => {
    expect(scanModelPath(modelFolder(), { metadata: false }).files.map(item => item.path)).toEqual(["model/model.skops"]);
  });
  it("puts CVE tags and metadata findings into SARIF", () => {
    const dir = modelFolder();
    const report = scanModelPath(dir);
    const skops = report.files.find(item => item.format === "skops")!;
    expect(skops.findings.find(item => item.qualified === "skops OperatorFuncNode")!.cves).toEqual(["CVE-2025-54412"]);
    const sarif = modelScanToSarif(report.files, { toolVersion: "test" }) as { runs: Array<{ tool: { driver: { rules: Array<{ id: string }> } }; results: Array<{ ruleId: string; level: string; properties: { tags?: string[]; cve?: string } }> }> };
    const [run] = sarif.runs;
    expect(run!.tool.driver.rules.map(rule => rule.id)).toContain("0/model-known-loader-vulnerability");
    const cve = run!.results.find(item => item.ruleId === "0/model-known-loader-vulnerability")!;
    expect(cve).toMatchObject({ level: "error", properties: { cve: "CVE-2025-54412", tags: ["security", "CVE-2025-54412"] } });
    expect(run!.results.find(item => item.ruleId === "0/model-unsafe-deserialization")!.properties.tags).toContain("CVE-2025-54412");
    const metadata = run!.results.filter(item => item.ruleId === "0/model-metadata");
    expect(metadata.map(item => item.level).sort()).toEqual(["error", "warning"]);
    expect(JSON.stringify(sarif)).not.toContain(GITHUB);
  });
  it("tags a dangerous chat template in a GGUF file with CVE-2024-34359", () => {
    expect(cveTags({ kind: "chat-template", risk: "dangerous", module: "jinja2", name: "x" }, { format: "gguf", path: "m.gguf" })).toEqual(["CVE-2024-34359"]);
    expect(cveTags({ kind: "chat-template", risk: "dangerous", module: "jinja2", name: "x" }, { format: "tokenizer-config", path: "tokenizer_config.json" })).toEqual([]);
  });
  it("a single metadata file can be scanned directly", () => {
    const dir = tmp();
    const path = join(dir, "README.md");
    writeFileSync(path, "Nothing to see. https://huggingface.co/org/model\n");
    expect(scanModelFile(path)).toMatchObject({ format: "model-card", verdict: "not-pickle", findings: [] });
  });
});
