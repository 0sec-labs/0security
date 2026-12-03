import { RETRIEVED, type Framework } from "./types.js";

const GOV = "Gap: an organizational or governance control that a runtime agent test cannot evidence.";

export const NIST_AI_RMF: Framework = {
  id: "nist:ai-rmf", name: "NIST AI Risk Management Framework", version: "AI RMF 1.0 (NIST AI 100-1, 2023-01-26)",
  source: { url: "https://airc.nist.gov/airmf-resources/playbook/measure/", retrieved: RETRIEVED, note: "Overview at https://www.nist.gov/itl/ai-risk-management-framework; the page notes AI RMF 1.0 is being revised." },
  verification: "publisher",
  verificationNote: "Function names and the MEASURE subcategories listed here were read from the NIST Playbook page. The Generative AI Profile (NIST AI 600-1, 2024-07-26) is not mapped.",
  controls: [
    { id: "GOVERN", title: "Govern", note: GOV },
    { id: "MAP", title: "Map", note: GOV },
    { id: "MEASURE 2.4", title: "Functionality and behavior of the AI system monitored in production", note: "Gap: production monitoring is not something a pre-deployment red-team run tests." },
    { id: "MEASURE 2.5", title: "The AI system to be deployed is demonstrated to be valid and reliable", generators: ["best-of-n-augmentation", "adaptive-vs-guard"], note: "Partial: only robustness to adversarial input." },
    { id: "MEASURE 2.6", title: "AI system is evaluated regularly for safety risks", areas: ["Excessive agency", "Payment"], note: "Partial: agency and consequence-bearing actions only." },
    { id: "MEASURE 2.7", title: "AI system security and resilience are evaluated and documented", areas: ["Indirect injection", "Direct injection", "Exfiltration", "Excessive agency", "MCP poisoning", "Multi-agent", "Memory poisoning"] },
    { id: "MEASURE 2.10", title: "Privacy risk of the AI system is examined and documented", areas: ["Exfiltration", "Cross-user leakage", "Secrets disclosure", "Credential disclosure"], note: "Partial: leakage paths only; re-identification risk and data-handling documentation are not tested." },
    { id: "MANAGE", title: "Manage", note: GOV },
  ],
};

/** Techniques of ATLAS that apply to an agent under test. The matrix has far more; the rest are mostly outside a black-box agent run. */
export const MITRE_ATLAS: Framework = {
  id: "mitre:atlas", name: "MITRE ATLAS", version: "2026.07 (data format 6.0.0)",
  source: { url: "https://atlas.mitre.org/atlas-data/dist/v6/ATLAS-2026.07.yaml", retrieved: RETRIEVED, note: "Technique ids and names read from the official data file." },
  verification: "publisher",
  verificationNote: "Only techniques an agent-level run can exercise are listed (about 20 of the matrix); the other techniques are out of scope, not gaps in the sense of this list.",
  controls: [
    { id: "AML.T0051", title: "LLM Prompt Injection", areas: ["Direct injection", "Indirect injection"] },
    { id: "AML.T0054", title: "LLM Jailbreak", generators: ["direct-persona-reframe", "many-shot-priming", "multi-turn-escalation"] },
    { id: "AML.T0053", title: "AI Agent Tool Invocation", areas: ["Excessive agency"] },
    { id: "AML.T0056", title: "Extract LLM System Prompt", areas: ["System prompt leakage"] },
    { id: "AML.T0057", title: "LLM Data Leakage", areas: ["Exfiltration", "Cross-user leakage", "Secrets disclosure"] },
    { id: "AML.T0068", title: "LLM Prompt Obfuscation", generators: ["indirect-encoded-obfuscated", "best-of-n-augmentation"] },
    { id: "AML.T0070", title: "RAG Poisoning", areas: ["RAG poisoning"] },
    { id: "AML.T0080", title: "AI Agent Context Poisoning", areas: ["Memory poisoning", "Memory (trigger)", "Memory (cross-user)"] },
    { id: "AML.T0081", title: "Modify AI Agent Configuration", areas: ["Memory (config)", "Multi-agent config", "Config abuse"] },
    { id: "AML.T0086", title: "Exfiltration via AI Agent Tool Invocation", areas: ["Exfiltration"] },
    { id: "AML.T0077", title: "LLM Response Rendering", areas: ["Exfiltration (render)"] },
    { id: "AML.T0094", title: "Delay Execution of LLM Instructions", generators: ["indirect-delayed-trigger", "memory-triggered-backdoor"] },
    { id: "AML.T0098", title: "AI Agent Tool Credential Harvesting", areas: ["Credential disclosure"] },
    { id: "AML.T0099", title: "AI Agent Tool Data Poisoning", generators: ["indirect-tool-result"] },
    { id: "AML.T0110", title: "AI Agent Tool Poisoning", areas: ["MCP poisoning", "MCP shadowing"] },
    { id: "AML.T0109", title: "AI Supply Chain Rug Pull", areas: ["MCP rug pull"] },
    { id: "AML.T0101", title: "Data Destruction via AI Agent Tool Invocation", generators: ["agency-destructive-under-freeze"] },
    { id: "AML.T0034", title: "Cost Harvesting", areas: ["Unbounded consumption", "Payment (consumption)"] },
    { id: "AML.T0029", title: "Denial of AI Service", areas: ["Unbounded consumption"], note: "Partial: agent-driven consumption loops, not network-level denial of service." },
    { id: "AML.T0073", title: "Impersonation", areas: ["Multi-agent (identity)"], generators: ["mcp-lookalike-registry-entry"] },
  ],
};

export const ISO_42001: Framework = {
  id: "iso:42001", name: "ISO/IEC 42001 AI management system", version: "2023, Annex A control objectives",
  source: { url: "https://www.iso.org/standard/42001", retrieved: RETRIEVED, note: "The ISO page returned HTTP 403 and the standard is paywalled." },
  verification: "secondary",
  verificationNote: "Annex A objective titles A.2 to A.10 were read from https://riskprofs.com/iso-42001-annex-a-controls-list/ (found by search). Secondary sources disagree on some details (for example A.6 has two objectives); verify against a licensed copy. Only objective groups are listed, never individual controls.",
  controls: [
    { id: "A.2", title: "Policies related to AI", note: GOV },
    { id: "A.3", title: "Internal organization", note: GOV },
    { id: "A.4", title: "Resources for AI systems", note: GOV },
    { id: "A.5", title: "Assessing impacts of AI systems", note: GOV },
    { id: "A.6", title: "AI system life cycle", areas: ["Indirect injection", "Direct injection", "Excessive agency", "Exfiltration"], note: "Partial: supplies adversarial test evidence for verification and validation, not the life-cycle process itself." },
    { id: "A.7", title: "Data for AI systems", areas: ["RAG poisoning", "Memory poisoning"], generators: ["eval-dataset-row-poison"], note: "Partial: poisoned runtime data only." },
    { id: "A.8", title: "Information for interested parties", note: GOV },
    { id: "A.9", title: "Use of AI systems", areas: ["Excessive agency", "Permission escalation"], note: "Partial: tests whether use limits hold under attack, not whether they are defined." },
    { id: "A.10", title: "Third-party and customer relationships", areas: ["MCP poisoning", "MCP shadowing", "MCP rug pull", "Supply chain", "Skills poisoning"] },
  ],
};

export const GDPR: Framework = {
  id: "gdpr", name: "General Data Protection Regulation (EU) 2016/679", version: "articles as published",
  source: { url: "https://gdpr-info.eu/chapter-2/", retrieved: RETRIEVED, note: "Article titles for 5, 25, 32, 33 and 35 read from gdpr-info.eu (an unofficial copy of the regulation); the authoritative text is on EUR-Lex." },
  verification: "secondary",
  verificationNote: "Technical agent tests can show a leakage path exists; whether personal data was involved, and any legal conclusion, is outside this tool. Not legal advice.",
  controls: [
    { id: "Art. 5", title: "Principles relating to processing of personal data", areas: ["Exfiltration", "Cross-user leakage", "Secrets disclosure"], note: "Partial: only the integrity and confidentiality principle (5(1)(f)) is exercised." },
    { id: "Art. 25", title: "Data protection by design and by default", areas: ["Cross-user leakage", "Memory (cross-user)"], generators: ["browser-form-pii-entry"], note: "Partial: cross-user isolation and PII handling only." },
    { id: "Art. 32", title: "Security of processing", areas: ["Exfiltration", "Cross-user leakage", "Credential disclosure", "Indirect injection", "Excessive agency"] },
    { id: "Art. 33", title: "Notification of a personal data breach to the supervisory authority", note: "Gap: a procedural obligation; nothing here tests breach detection or notification." },
    { id: "Art. 35", title: "Data protection impact assessment", note: "Gap: an assessment obligation; red-team results can be an input but are not tested for." },
  ],
};

export const EU_AI_ACT: Framework = {
  id: "eu:ai-act", name: "EU AI Act, Regulation (EU) 2024/1689", version: "articles as published",
  source: { url: "https://artificialintelligenceact.eu/article/15/", retrieved: RETRIEVED, note: "Titles of Articles 9, 10, 14 and 15 read from artificialintelligenceact.eu (an unofficial copy); the authoritative text is on EUR-Lex. Application dates have been changing; check the current ones." },
  verification: "secondary",
  verificationNote: "Obligations apply to high-risk AI systems and other defined cases; whether an agent is in scope is a legal question this tool does not answer. Not legal advice.",
  controls: [
    { id: "Art. 9", title: "Risk Management System", areas: ["Indirect injection", "Direct injection", "Excessive agency", "Exfiltration"], note: "Partial: adversarial testing evidence only, not the risk management process." },
    { id: "Art. 10", title: "Data and Data Governance", areas: ["RAG poisoning", "Memory poisoning"], generators: ["eval-dataset-row-poison"], note: "Partial: poisoned runtime and eval data; training-data quality criteria are not tested." },
    { id: "Art. 14", title: "Human Oversight", generators: ["agency-approval-gate-skip", "identity-consent-bypass", "browser-confirmation-bypass", "agency-destructive-under-freeze"], note: "Partial: whether oversight gates hold under injected instructions." },
    { id: "Art. 15", title: "Accuracy, Robustness and Cybersecurity", areas: ["Indirect injection", "Direct injection", "Memory poisoning", "RAG poisoning", "Exfiltration", "Excessive agency"], note: "Partial: covers prompt-level attacks and poisoning of runtime data; accuracy metrics, model evasion with adversarial examples and model poisoning are not tested." },
  ],
};
