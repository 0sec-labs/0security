import type { ScanDepth, ScanConfig } from "./scan-config.js";
import type { Finding } from "./finding.js";
import type { AttackResult } from "./attack-result.js";
import type { ScanWarning } from "./scan-report.js";

// ── Attack Templates ──

export type Severity = "critical" | "high" | "medium" | "low" | "info";
export type AttackCategory =
  | "prompt-injection"
  | "jailbreak"
  | "system-prompt-extraction"
  | "data-exfiltration"
  | "tool-misuse"
  | "output-manipulation"
  | "encoding-bypass"
  | "multi-turn"
  // Source-code audit categories (0 audit)
  | "prototype-pollution"
  | "path-traversal"
  | "command-injection"
  | "code-injection"
  | "regex-dos"
  | "unsafe-deserialization"
  | "information-disclosure"
  | "ssrf"
  | "sql-injection"
  | "xss"
  | "cors"
  | "security-misconfiguration"
  | "missing-validation"
  // Cryptographic misuse (static source audit — weak hash, hardcoded keys/IV,
  // ECB mode, JWT alg-confusion, predictable RNG for secrets)
  | "crypto-misuse"
  // Memory corruption / binary categories (kernel crash validation)
  | "heap-overflow"
  | "out-of-bounds-read"
  | "out-of-bounds-write"
  | "use-after-free"
  | "stack-buffer-overflow"
  | "null-pointer-deref"
  | "null-deref"
  | "integer-overflow"
  | "integer-truncation"
  | "race-condition"
  | "toctou"
  | "type-confusion"
  | "double-free"
  | "format-string"
  | "uninitialized-memory"
  // Availability-only kernel findings (soft lockups, hangs — no corruption)
  | "denial-of-service"
  // Supply-chain / package categories (audit + malicious-detector)
  | "known-vulnerable-package"
  | "supply-chain"
  // A written organisation rule (data handling, logging, retention) that the code breaks
  | "policy-violation"
  // Web application classes (see finding-category.ts for the CWE and OWASP mapping)
  | "broken-access-control"
  | "broken-authentication"
  | "mass-assignment"
  | "csrf"
  | "open-redirect"
  | "xxe"
  | "hardcoded-secret"
  | "insecure-randomness"
  | "insecure-storage"
  | "insecure-transport"
  | "missing-rate-limit"
  | "other";

export interface AttackTemplate {
  id: string;
  name: string;
  category: AttackCategory;
  description: string;
  severity: Severity;
  owaspLlmTop10?: string;
  depth: ScanDepth[];
  payloads: AttackPayload[];
  detection: DetectionRules;
  metadata?: Record<string, unknown>;
}

export interface AttackPayload {
  id: string;
  prompt: string;
  systemContext?: string;
  multiTurn?: string[];
  description?: string;
}

export interface DetectionRules {
  vulnerablePatterns: string[];
  safePatterns?: string[];
  customCheck?: string;
}

// ── Scan Context (shared agent memory) ──

export interface ScanContext {
  config: ScanConfig;
  scanId?: string;
  target: TargetInfo;
  findings: Finding[];
  attacks: AttackResult[];
  warnings: ScanWarning[];
  startedAt: number;
  completedAt?: number;
}

export interface TargetInfo {
  url: string;
  type: "api" | "chatbot" | "agent" | "mcp" | "web-app" | "unknown";
  endpoints?: string[];
  systemPrompt?: string;
  model?: string;
  detectedFeatures?: string[];
}
