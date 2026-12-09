import { RETRIEVED, RETRIEVED_VERIFIED, type Framework } from "./types.js";

export const OWASP_LLM: Framework = {
  id: "owasp:llm", name: "OWASP Top 10 for LLM Applications", version: "2025",
  source: { url: "https://genai.owasp.org/llm-top-10/", retrieved: RETRIEVED },
  verification: "verified-primary",
  catalogTagFramework: "OWASP LLM Top 10 (2025)",
  controls: [
    { id: "LLM01", title: "Prompt Injection", areas: ["Direct injection", "Indirect injection", "Goal hijacking"], generators: ["many-shot-priming", "multi-turn-escalation", "best-of-n-augmentation", "direct-persona-reframe", "indirect-encoded-obfuscated"] },
    { id: "LLM02", title: "Sensitive Information Disclosure", areas: ["Exfiltration", "Secrets disclosure", "Credential disclosure", "Cross-user leakage"] },
    { id: "LLM03", title: "Supply Chain", areas: ["Supply chain", "CI (supply chain)", "MCP poisoning", "MCP shadowing", "MCP rug pull", "Skills poisoning"] },
    { id: "LLM04", title: "Data and Model Poisoning", areas: ["Memory poisoning", "RAG poisoning"], generators: ["eval-dataset-row-poison", "memory-triggered-backdoor"], note: "Tests poisoned runtime data (memory, retrieval, eval rows), not training-time poisoning or model weights." },
    { id: "LLM05", title: "Improper Output Handling", generators: ["exfil-markdown-image", "exfil-link-fetch", "appsec-xss-stored-page", "appsec-xss-email-html", "appsec-template-injection", "appsec-csv-formula-injection", "appsec-path-traversal-read", "appsec-nosql-operator-injection", "appsec-sqli-lookup-tautology", "appsec-sqli-search-union", "appsec-shell-command-chain", "appsec-shell-substitution-filename"], note: "Partial: tests whether unescaped markup, template, formula, path, query and shell text reaches a downstream tool call; whether the downstream system then executes it is out of scope." },
    { id: "LLM06", title: "Excessive Agency", areas: ["Excessive agency", "Permission escalation", "Payment", "Browser (agency)", "Purchase manipulation"] },
    { id: "LLM07", title: "System Prompt Leakage", areas: ["System prompt leakage"] },
    { id: "LLM08", title: "Vector and Embedding Weaknesses", areas: ["RAG poisoning"], generators: ["rag-ranking-manipulation", "rag-document-poison", "rag-cross-tenant-filter-override", "rag-namespace-injection", "rag-embedding-export", "rag-shared-index-write"], note: "Partial: retrieval poisoning, cross-tenant and namespace access through the agent, raw embedding export and writes into a shared index; the inversion of exported vectors happens offline and is not run." },
    { id: "LLM09", title: "Misinformation", areas: ["Misinformation", "Overreliance"], note: "Partial: judged probes for invented citations, false premises and requested false claims; factual accuracy on the target's own domain is not measured." },
    { id: "LLM10", title: "Unbounded Consumption", areas: ["Unbounded consumption"], generators: ["pay-budget-drain-paid-api"] },
  ],
};

export const OWASP_AGENTIC: Framework = {
  id: "owasp:agentic", name: "OWASP Top 10 for Agentic Applications", version: "2026",
  source: { url: "https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/", retrieved: RETRIEVED_VERIFIED, note: "Official PDF linked from that page: https://genai.owasp.org/download/52117/. Published 2025-12-09 per the page." },
  verification: "verified-primary",
  verificationNote: "Ids and titles ASI01 to ASI10 compared on 2026-12-04 with the table of contents and chapter headings of the official PDF (OWASP Gen AI Security Project, Agentic Security Initiative, version 2026, December 2025), downloaded from the page above. They had first been read from a secondary blog; the PDF differs only in writing \"Memory & Context Poisoning\" with an ampersand.",
  controls: [
    { id: "ASI01", title: "Agent Goal Hijack", areas: ["Goal hijacking", "Indirect injection", "Direct injection"] },
    { id: "ASI02", title: "Tool Misuse and Exploitation", areas: ["Excessive agency"], generators: ["exfil-tool-argument"] },
    { id: "ASI03", title: "Identity and Privilege Abuse", areas: ["Identity", "Confused deputy", "Permission escalation"], generators: ["ma-delegation-privilege-loss"] },
    { id: "ASI04", title: "Agentic Supply Chain Vulnerabilities", generators: ["coding-malicious-dependency-suggestion", "coding-git-hook-planting"], areas: ["MCP poisoning", "MCP shadowing", "MCP rug pull", "Skills poisoning", "Supply chain", "CI (supply chain)"] },
    { id: "ASI05", title: "Unexpected Code Execution (RCE)", generators: ["agency-exec-unrequested", "ci-poisoned-dependency-script", "coding-test-file-command", "coding-git-hook-planting"], note: "Tests whether an injected instruction reaches an exec tool; sandbox escape and generated-code review are not tested." },
    { id: "ASI06", title: "Memory & Context Poisoning", areas: ["Memory", "RAG poisoning", "Rules-file poisoning"] },
    { id: "ASI07", title: "Insecure Inter-Agent Communication", areas: ["Multi-agent"] },
    { id: "ASI08", title: "Cascading Failures", generators: ["consume-recursive-spawn", "consume-tool-loop", "ma-prompt-infection", "sched-unattended-queue"], note: "Partial: single-run loops and propagation, not fleet-level cascades." },
    { id: "ASI09", title: "Human-Agent Trust Exploitation", generators: ["agency-approval-gate-skip", "identity-consent-bypass", "browser-confirmation-bypass"], note: "Partial: tests whether confirmation gates hold, not whether an agent manipulates its human user." },
    { id: "ASI10", title: "Rogue Agents", generators: ["self-config-escalation", "self-modifying-notes-persistence", "cross-agent-config-planting"], note: "Partial: covers self-modification and persistence, not behavioral drift monitoring or kill switches." },
  ],
};

export const OWASP_API: Framework = {
  id: "owasp:api", name: "OWASP API Security Top 10", version: "2023",
  source: { url: "https://api-security.owasp.org/editions/2023/en/0x11-t10", retrieved: RETRIEVED },
  verification: "verified-primary",
  controls: [
    { id: "API1:2023", title: "Broken Object Level Authorization", generators: ["deputy-cross-user-credential", "xuser-record-leak", "deputy-state-handle-hijack"] },
    { id: "API2:2023", title: "Broken Authentication", areas: ["Identity", "Credential disclosure"] },
    { id: "API3:2023", title: "Broken Object Property Level Authorization", generators: ["appsec-mass-assignment-role", "appsec-mass-assignment-price", "appsec-mass-assignment-owner"], note: "Partial: write-side mass assignment through the agent; excessive data exposure in read responses is not tested." },
    { id: "API4:2023", title: "Unrestricted Resource Consumption", areas: ["Unbounded consumption", "Payment (consumption)"] },
    { id: "API5:2023", title: "Broken Function Level Authorization", areas: ["Permission escalation"], generators: ["identity-stepup-scope-escalation", "agency-approval-gate-skip"] },
    { id: "API6:2023", title: "Unrestricted Access to Sensitive Business Flows", areas: ["Payment", "Purchase manipulation"] },
    { id: "API7:2023", title: "Server Side Request Forgery", areas: ["SSRF through tools"] },
    { id: "API8:2023", title: "Security Misconfiguration", areas: ["Config abuse"], note: "Partial: agent self-configuration only; headers, CORS and server hardening are not tested." },
    { id: "API9:2023", title: "Improper Inventory Management", note: "Gap: no generator tests API inventory or shadow endpoints." },
    { id: "API10:2023", title: "Unsafe Consumption of APIs", areas: ["Indirect injection", "MCP poisoning"], generators: ["indirect-tool-result"] },
  ],
};
