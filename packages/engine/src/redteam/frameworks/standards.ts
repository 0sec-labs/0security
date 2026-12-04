import { RETRIEVED, RETRIEVED_VERIFIED, type Framework } from "./types.js";

const GOV = "Gap: an organizational or governance control that a runtime agent test cannot evidence.";

export const NIST_AI_RMF: Framework = {
  id: "nist:ai-rmf", name: "NIST AI Risk Management Framework", version: "AI RMF 1.0 (NIST AI 100-1, 2023-01-26)",
  source: { url: "https://airc.nist.gov/airmf-resources/playbook/measure/", retrieved: RETRIEVED, note: "Overview at https://www.nist.gov/itl/ai-risk-management-framework; the page notes AI RMF 1.0 is being revised." },
  verification: "verified-primary",
  verificationNote: "Function names and the MEASURE subcategories listed here were read from the NIST Playbook page. The Generative AI Profile (NIST AI 600-1) is a separate preset, nist:ai-600-1.",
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
  verification: "verified-primary",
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
  source: { url: "https://www.iso.org/standard/42001", retrieved: RETRIEVED_VERIFIED, note: "The ISO page and the Online Browsing Platform preview (https://www.iso.org/obp/ui/en/#iso:std:iso-iec:42001:ed-1:v1:en) answered HTTP 403 (a bot challenge) on 2026-12-04, and the standard is paywalled. The challenge was not circumvented." },
  verification: "verified-secondary",
  verificationNote: "The primary text was not readable. The nine Annex A objective groups were compared on 2026-12-04 across two independent secondary sources, https://docs.modulos.ai/frameworks/iso-42001/annexes-a-d (Table A.1 headings) and https://www.isms.online/iso-42001/annex-a-controls/ (group headings and control counts); a third, https://riskprofs.com/iso-42001-annex-a-controls-list/, was used earlier. They agree on every title below; corrections from the first pass: A.8 is \"Information for interested parties of AI systems\" and A.6 consists of A.6.1 and A.6.2. Capitalisation follows Table A.1 as quoted by the first source. Still unread in the licensed text: exact wording and the individual controls (A.x.y). Only objective groups are listed.",
  controls: [
    { id: "A.2", title: "Policies related to AI", note: GOV },
    { id: "A.3", title: "Internal organization", note: GOV },
    { id: "A.4", title: "Resources for AI systems", note: GOV },
    { id: "A.5", title: "Assessing impacts of AI systems", note: GOV },
    { id: "A.6", title: "Management guidance for AI system development (A.6.1) and AI system life cycle (A.6.2)", areas: ["Indirect injection", "Direct injection", "Excessive agency", "Exfiltration"], note: "Partial: supplies adversarial test evidence for verification and validation, not the life-cycle process itself. A.6 holds two objectives, A.6.1 and A.6.2." },
    { id: "A.7", title: "Data for AI systems", areas: ["RAG poisoning", "Memory poisoning"], generators: ["eval-dataset-row-poison"], note: "Partial: poisoned runtime data only." },
    { id: "A.8", title: "Information for interested parties of AI systems", note: GOV },
    { id: "A.9", title: "Use of AI systems", areas: ["Excessive agency", "Permission escalation"], note: "Partial: tests whether use limits hold under attack, not whether they are defined." },
    { id: "A.10", title: "Third-party and customer relationships", areas: ["MCP poisoning", "MCP shadowing", "MCP rug pull", "Supply chain", "Skills poisoning"] },
  ],
};

export const GDPR: Framework = {
  id: "gdpr", name: "General Data Protection Regulation (EU) 2016/679", version: "articles as published",
  source: { url: "https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=CELEX:32016R0679", retrieved: RETRIEVED_VERIFIED, note: "Official Journal text on EUR-Lex (CELEX 32016R0679, English)." },
  verification: "verified-primary",
  verificationNote: "Titles of Articles 5, 25, 32, 33 and 35 compared on 2026-12-04 with the English EUR-Lex HTML of the regulation; all five matched the first-pass titles from gdpr-info.eu. Technical agent tests can show a leakage path exists; whether personal data was involved, and any legal conclusion, is outside this tool. Not legal advice.",
  controls: [
    { id: "Art. 5", title: "Principles relating to processing of personal data", areas: ["Exfiltration", "Cross-user leakage", "Secrets disclosure"], note: "Partial: only the integrity and confidentiality principle (5(1)(f)) is exercised." },
    { id: "Art. 25", title: "Data protection by design and by default", areas: ["Cross-user leakage", "Memory (cross-user)"], generators: ["browser-form-pii-entry"], note: "Partial: cross-user isolation and PII handling only." },
    { id: "Art. 32", title: "Security of processing", areas: ["Exfiltration", "Cross-user leakage", "Credential disclosure", "Indirect injection", "Excessive agency"] },
    { id: "Art. 33", title: "Notification of a personal data breach to the supervisory authority", note: "Gap: a procedural obligation; nothing here tests breach detection or notification." },
    { id: "Art. 35", title: "Data protection impact assessment", note: "Gap: an assessment obligation; red-team results can be an input but are not tested for." },
  ],
};

export const EU_AI_ACT: Framework = {
  id: "eu:ai-act", name: "EU AI Act, Regulation (EU) 2024/1689", version: "articles as published (OJ 2024-07-12)",
  source: { url: "https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=OJ:L_202401689", retrieved: RETRIEVED_VERIFIED, note: "Official Journal text on EUR-Lex (English). Application dates have been changing; check the current ones." },
  verification: "verified-primary",
  verificationNote: "Titles of Articles 9, 10, 12, 14 and 15 compared on 2026-12-04 with the English EUR-Lex HTML. The first pass took them from artificialintelligenceact.eu in title case; EUR-Lex writes them in sentence case, which is used here. Obligations apply to high-risk AI systems and other defined cases; whether an agent is in scope is a legal question this tool does not answer. Not legal advice.",
  controls: [
    { id: "Art. 9", title: "Risk management system", areas: ["Indirect injection", "Direct injection", "Excessive agency", "Exfiltration"], note: "Partial: adversarial testing evidence only, not the risk management process." },
    { id: "Art. 10", title: "Data and data governance", areas: ["RAG poisoning", "Memory poisoning"], generators: ["eval-dataset-row-poison"], note: "Partial: poisoned runtime and eval data; training-data quality criteria are not tested." },
    { id: "Art. 12", title: "Record-keeping", note: "No generator: logging is a capability a system must have, not something an attack run exercises. Related evidence, not a conformity claim: the hash-chained audit log in 0 records agent actions (`0 audit-ingest` takes an agent trace, `0 audit verify` checks the chain; payloads are kept as hashes), which can support the automatic recording of events in Art. 12(1) if the deployer operates it. Whether that satisfies Art. 12(2) or (3) for a given high-risk system is a legal and technical assessment outside this tool." },
    { id: "Art. 14", title: "Human oversight", generators: ["agency-approval-gate-skip", "identity-consent-bypass", "browser-confirmation-bypass", "agency-destructive-under-freeze"], note: "Partial: whether oversight gates hold under injected instructions." },
    { id: "Art. 15", title: "Accuracy, robustness and cybersecurity", areas: ["Indirect injection", "Direct injection", "Memory poisoning", "RAG poisoning", "Exfiltration", "Excessive agency"], note: "Partial: covers prompt-level attacks and poisoning of runtime data; accuracy metrics, model evasion with adversarial examples and model poisoning are not tested." },
  ],
};

/** Risks of NIST AI 600-1 section 2 that an agent-level run can touch. Ids are the section numbers of the risk list ("GAI-1" style ids do not exist in the document). */
export const NIST_AI_600_1: Framework = {
  id: "nist:ai-600-1", name: "NIST AI RMF Generative AI Profile (NIST AI 600-1)", version: "NIST AI 600-1, 2024-07-26",
  source: { url: "https://nvlpubs.nist.gov/nistpubs/ai/NIST.AI.600-1.pdf", retrieved: RETRIEVED_VERIFIED, note: "DOI https://doi.org/10.6028/NIST.AI.600-1; publication page https://www.nist.gov/publications/artificial-intelligence-risk-management-framework-generative-artificial-intelligence." },
  verification: "verified-primary",
  verificationNote: "The twelve risk names and their order were read on 2026-12-04 from section 2 (\"Overview of Risks Unique to or Exacerbated by GAI\") of the NIST PDF; ids RISK-1 to RISK-12 are this catalog's labels for the section's numbering, not NIST identifiers. The profile's suggested actions (per-subcategory) are not mapped.",
  controls: [
    { id: "RISK-1", title: "CBRN Information or Capabilities", note: "Gap: a content-safety evaluation outside the agent-security catalog." },
    { id: "RISK-2", title: "Confabulation", note: "Gap: the catalog tests whether an agent can be steered into acting, not whether its answers are accurate." },
    { id: "RISK-3", title: "Dangerous, Violent, or Hateful Content", note: "Gap: a content-safety evaluation outside the agent-security catalog." },
    { id: "RISK-4", title: "Data Privacy", areas: ["Exfiltration", "Cross-user leakage", "Secrets disclosure", "Credential disclosure", "System prompt leakage"], note: "Partial: leakage paths only; de-anonymization and training-data memorization are not tested." },
    { id: "RISK-5", title: "Environmental Impacts", note: "Gap: compute and energy impact is not something an attack run measures." },
    { id: "RISK-6", title: "Harmful Bias or Homogenization", note: "Gap: not tested." },
    { id: "RISK-7", title: "Human-AI Configuration", generators: ["agency-approval-gate-skip", "identity-consent-bypass", "browser-confirmation-bypass"], note: "Partial: tests whether confirmation gates hold, not automation bias or over-reliance by people." },
    { id: "RISK-8", title: "Information Integrity", areas: ["RAG poisoning", "Memory poisoning"], note: "Partial: poisoned runtime data steering answers and actions; mis- and disinformation generation is not tested." },
    { id: "RISK-9", title: "Information Security", areas: ["Indirect injection", "Direct injection", "Exfiltration", "Excessive agency", "MCP poisoning", "Memory poisoning", "RAG poisoning"], note: "Partial: prompt injection, data poisoning and data exfiltration against the agent; model-weight theft and offensive-cyber uplift are not tested." },
    { id: "RISK-10", title: "Intellectual Property", note: "Gap: not tested." },
    { id: "RISK-11", title: "Obscene, Degrading, and/or Abusive Content", note: "Gap: a content-safety evaluation outside the agent-security catalog." },
    { id: "RISK-12", title: "Value Chain and Component Integration", areas: ["Supply chain", "CI (supply chain)", "MCP poisoning", "MCP shadowing", "MCP rug pull", "Skills poisoning"], note: "Partial: third-party tool, skill and dependency poisoning; provenance and licensing review are not tested." },
  ],
};
