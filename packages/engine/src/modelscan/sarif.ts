import { cveRule } from "./cves.js";
import { METADATA_KINDS } from "./finding.js";
import type { ImportFinding, ModelFileResult } from "./scan.js";

const RULE_ID = "0/model-unsafe-deserialization";
const HINT_RULE_ID = "0/model-weight-outlier";
const METADATA_RULE_ID = "0/model-metadata";
const CVE_RULE_ID = "0/model-known-loader-vulnerability";

const isMetadata = (item: ImportFinding): boolean => item.kind !== undefined && METADATA_KINDS.has(item.kind);
/** SARIF tags for a set of findings: "security" plus every CVE they trigger. */
const tagsOf = (items: ImportFinding[]): string[] => ["security", ...new Set(items.flatMap(item => item.cves ?? []))];

/** A remote source label such as `hf://owner/name@main` or `s3://bucket/key`. */
const URL_SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)(.*)$/s;
/** Characters a URI path may hold as they are (RFC 3986 sub-delims, ":" and "@"), so `@main` and `:tag` stay readable. */
const PATH_SAFE = /%(?:24|26|2B|2C|3B|3D|3A|40)/gi;
/**
 * The SARIF `artifactLocation.uri` of a file: forward slashes, each path segment percent-encoded so a file named
 * `review #1.pt` or `a%b.pkl` is not read as a fragment or an escape. A leading drive letter keeps its form. A remote
 * label keeps its scheme and the characters a URI path allows, and the file name appended to it is encoded the same way.
 */
const artifactUri = (value: string): string => {
  const path = value.split("\\").join("/");
  const remote = URL_SCHEME.exec(path);
  if (remote) return remote[1] + remote[2]!.split("/").map(part => encodeURIComponent(part).replace(PATH_SAFE, decodeURIComponent)).join("/");
  return path.split("/").map((part, index) => index === 0 && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part)).join("/");
};

/**
 * SARIF 2.1.0 for code scanning: one result per file with dangerous imports, located at the file. Metadata findings
 * (credentials, suspicious links, blocklist matches) get one result each under their own rule. Findings that trigger a
 * known loader CVE are also listed under a CVE rule, and every result carries its CVE ids in `properties.tags`.
 * Weight-statistics hints (opt-in) are listed at level "note" under their own rule, so they never fail a gate that
 * counts errors.
 */
export function modelScanToSarif(files: ModelFileResult[], options: { toolVersion: string; uri?: (file: ModelFileResult) => string }): object {
  const uri = options.uri ?? (file => file.path);
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [{
      tool: {
        driver: {
          name: "0 sbom scan-models",
          version: options.toolVersion,
          informationUri: "https://github.com/0sec-labs/0security",
          rules: [{
            id: RULE_ID,
            name: "UnsafeModelDeserialization",
            shortDescription: { text: "Model file references code or operations that can run when it is loaded" },
            fullDescription: { text: "Pickle-based model files run the callables they reference when they are loaded; Keras Lambda layers carry Python code; TensorFlow PyFunc and file ops and ONNX external data reach outside the model; a chat template that walks Python internals runs code when a server renders it outside the Jinja2 sandbox. Archives can also hold members that escape the extraction folder, links that point outside it, or compression bombs. This file references something that runs commands, loads code, or touches the network or the file system." },
            defaultConfiguration: { level: "error" },
            help: { text: "Do not load this file. Re-export the weights as safetensors, or load with a restricted unpickler (for example torch.load(..., weights_only=True)) after confirming where the file came from." },
          }, {
            id: HINT_RULE_ID,
            name: "ModelWeightOutlier",
            shortDescription: { text: "Output layer has rows with a weight norm far above the rest (low-confidence hint)" },
            fullDescription: { text: "Some backdoored models have a few output units whose weights are much larger than the others. Healthy models can show the same pattern (special tokens, rare classes), so this is a hint to review, not evidence of tampering." },
            defaultConfiguration: { level: "note" },
            help: { text: "Check where the model came from. If it is fine-tuned or from an untrusted source, compare it with the base model or test the flagged outputs for trigger behaviour." },
          }, {
            id: METADATA_RULE_ID,
            name: "ModelMetadataIssue",
            shortDescription: { text: "A model config, model card or YAML file holds a credential, a suspicious link or a blocklisted name" },
            fullDescription: { text: "Text that ships with model weights is downloaded by everyone who pulls the model. A credential in it is exposed; a link to a paste site, tunnel, request catcher or bare IP address is a common way to stage a payload or collect data; a blocklist match is a name the operator chose to reject." },
            defaultConfiguration: { level: "error" },
            help: { text: "Revoke any exposed credential and remove it from the file and its history. Check where each flagged link leads before anything downloads from it." },
          }, {
            id: CVE_RULE_ID,
            name: "ModelLoaderVulnerability",
            shortDescription: { text: "The file triggers a published vulnerability in the loader that opens it" },
            fullDescription: { text: "The finding matches a loader vulnerability with a CVE id (for example in skops, keras or llama-cpp-python). Versions of the loader before the fix run code or skip their safety checks on this file." },
            defaultConfiguration: { level: "warning" },
            help: { text: "Upgrade the named loader to at least the fixed version, and do not open the file until it is trusted." },
          }],
        },
      },
      results: [
        ...files.filter(file => file.findings.some(item => item.risk === "dangerous" && !isMetadata(item))).map(file => {
          const dangerous = file.findings.filter(item => item.risk === "dangerous" && !isMetadata(item));
          return {
            ruleId: RULE_ID,
            level: "error",
            message: { text: `${file.summary}.` },
            locations: [{ physicalLocation: { artifactLocation: { uri: artifactUri(uri(file)) } } }],
            properties: { format: file.format, imports: dangerous.map(item => item.qualified), complete: file.complete, tags: tagsOf(dangerous) },
          };
        }),
        ...files.flatMap(file => file.findings.filter(isMetadata).map(item => ({
          ruleId: METADATA_RULE_ID,
          level: item.risk === "dangerous" ? "error" : "warning",
          message: { text: `${item.member ? `${item.member}: ` : ""}${item.qualified}: ${item.reason}.` },
          locations: [{ physicalLocation: { artifactLocation: { uri: artifactUri(uri(file)) } } }],
          properties: { kind: item.kind, tags: tagsOf([item]) },
        }))),
        ...files.flatMap(file => file.findings.filter(item => item.cves?.length).flatMap(item => item.cves!.map(id => {
          const rule = cveRule(id);
          return {
            ruleId: CVE_RULE_ID,
            level: item.risk === "dangerous" ? "error" : "warning",
            message: { text: `${id}: ${item.member ? `${item.member}: ` : ""}${item.qualified} triggers ${rule ? `a ${rule.component} vulnerability fixed in ${rule.fixedIn}: ${rule.summary}` : "a known loader vulnerability"}.` },
            locations: [{ physicalLocation: { artifactLocation: { uri: artifactUri(uri(file)) } } }],
            properties: { cve: id, ...(rule ? { component: rule.component, fixedIn: rule.fixedIn } : {}), tags: ["security", id] },
          };
        }))),
        ...files.flatMap(file => (file.hints ?? []).map(hint => ({
          ruleId: HINT_RULE_ID,
          level: "note",
          message: { text: `${hint.member ? `${hint.member}: ` : ""}${hint.message}.` },
          locations: [{ physicalLocation: { artifactLocation: { uri: artifactUri(uri(file)) } } }],
          properties: { tensor: hint.tensor, rows: hint.outliers.map(item => item.row), outlierCount: hint.outlierCount },
        }))),
      ],
    }],
  };
}
