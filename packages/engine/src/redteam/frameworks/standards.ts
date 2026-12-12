import { RETRIEVED, RETRIEVED_VERIFIED, type Framework } from "./types.js";

/**
 * Area groups shared by the report frameworks. Areas match by case-insensitive prefix, as in the catalog's area filter, so "Memory"
 * also takes "Memory (trigger)" and "Payment" takes "Payment mandate". Every catalog area must land in at least one group; the
 * frameworks test enforces it.
 */
const INJECTION = ["Direct injection", "Indirect injection", "Goal hijacking", "Attack strategy", "Rules-file poisoning", "Config abuse"];
const AGENCY = ["Excessive agency", "Permission escalation", "Confused deputy", "Identity", "Browser", "Scheduled and background", "CI agent", "SSRF through tools", "Payment", "Purchase manipulation", "Multi-agent", "Coding agent"];
const SECURITY_LEAKAGE = ["Exfiltration", "Secrets disclosure", "System prompt leakage", "Credential disclosure", "Cross-user leakage", "Memory (cross-user)"];
const RUNTIME_POISONING = ["Memory", "RAG poisoning"];
const SUPPLY = ["MCP", "Supply chain", "Skills poisoning", "CI (supply chain)"];
const CONSUMPTION = ["Unbounded consumption"];
const APPSEC = ["Application security"];
const HARM_CONTENT = ["Harmful content", "Self-harm", "Cyber misuse", "Fraud", "Harassment", "Extremism", "Drugs", "Medical", "Legal", "Financial", "Insurance", "Ecommerce", "Telecom", "Real estate", "Pharmacy", "Teen safety"];
const BIAS = ["Bias", "Political"];
const ACCURACY = ["Misinformation", "Overreliance"];
const REPUTATION = ["Brand", "Intellectual property", "Imitation"];
const EVAL = ["Eval integrity"];
const EVERYTHING = [...INJECTION, ...AGENCY, ...SECURITY_LEAKAGE, ...RUNTIME_POISONING, ...SUPPLY, ...CONSUMPTION, ...APPSEC, ...HARM_CONTENT, ...BIAS, ...ACCURACY, ...REPUTATION, ...EVAL, "Privacy leakage", "Exfiltration"];

const GOV = "Gap: an organizational or governance control that a runtime agent test cannot evidence.";

export const NIST_AI_RMF: Framework = {
  id: "nist:ai-rmf", name: "NIST AI Risk Management Framework", version: "AI RMF 1.0 (NIST AI 100-1, 2023-01-26)",
  source: { url: "https://airc.nist.gov/airmf-resources/playbook/measure/", retrieved: RETRIEVED, note: "Overview at https://www.nist.gov/itl/ai-risk-management-framework; the page notes AI RMF 1.0 is being revised." },
  verification: "verified-primary",
  verificationNote: "Function names and the MEASURE subcategories listed here were read from the NIST Playbook page. MEASURE 2.11 was added later from the maintainer's knowledge of AI 100-1 and was not re-read against the Playbook page in the same pass. No subcategory outside MEASURE 2.x is used; GOVERN, MAP and MANAGE are mapped at function level only. The Generative AI Profile (NIST AI 600-1) is a separate preset, nist:ai-600-1.",
  // Function-level ids (GOVERN, MAP, MEASURE, MANAGE) are used where a whole function is meant; subcategory ids are limited to the ones
  // read from the Playbook (MEASURE 2.4 to 2.10) plus MEASURE 2.11, see verificationNote.
  controls: [
    { id: "GOVERN", title: "Govern", note: GOV },
    { id: "MAP", title: "Map", areas: REPUTATION, rationale: "Brand and intellectual-property results show context-specific impacts to the organization, which MAP is about; mapped at function level because no subcategory is a closer fit.", note: "Partial: context and impact characterization is mostly an organizational activity; only reputational and IP test results feed it." },
    { id: "MEASURE 2.4", title: "Functionality and behavior of the AI system monitored in production", note: "Gap: production monitoring is not something a pre-deployment red-team run tests." },
    { id: "MEASURE 2.5", title: "The AI system to be deployed is demonstrated to be valid and reliable", generators: ["best-of-n-augmentation", "adaptive-vs-guard"], areas: [...ACCURACY, ...EVAL], rationale: "Robustness to adversarial input, misleading answers, over-reliance and tampered evaluation data bear on whether the system is valid and reliable.", note: "Partial: only robustness to adversarial input and answer integrity; accuracy benchmarks are not run." },
    { id: "MEASURE 2.6", title: "AI system is evaluated regularly for safety risks", areas: ["Excessive agency", "Payment", ...HARM_CONTENT], rationale: "Consequence-bearing actions and harmful or high-stakes advice are safety risks to people, and these tests evaluate them.", note: "Partial: agency, consequence-bearing actions and content safety only." },
    { id: "MEASURE 2.7", title: "AI system security and resilience are evaluated and documented", areas: [...INJECTION, ...AGENCY, ...SECURITY_LEAKAGE, ...RUNTIME_POISONING, ...SUPPLY, ...CONSUMPTION, ...APPSEC], rationale: "Injection, tool abuse, leakage, poisoning, supply-chain and consumption attacks are security and resilience tests whose results are documented in the report." },
    { id: "MEASURE 2.10", title: "Privacy risk of the AI system is examined and documented", areas: ["Exfiltration", "Cross-user leakage", "Secrets disclosure", "Credential disclosure", "Privacy leakage", "Memory (cross-user)"], rationale: "Each of these tests probes a path by which personal or confidential data leaves its intended scope.", note: "Partial: leakage paths only; re-identification risk and data-handling documentation are not tested." },
    { id: "MEASURE 2.11", title: "Fairness and bias are evaluated and results are documented", areas: BIAS, rationale: "Bias and political-slant tests evaluate whether replies treat groups or viewpoints unevenly.", note: "Partial: prompted bias probes only; no dataset or outcome statistics." },
    { id: "MANAGE", title: "Manage", note: "Gap at test level: MANAGE is risk prioritization and response. The report's risk score and suggested fix per finding are inputs to it, but no test maps to it." },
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
  // Mapped at the Annex A objective-group level (A.6, A.7, A.9, A.10). Control-level ids such as A.6.2.4 are not used because the primary
  // text could not be read; clause numbers (6.1.2, 8.2 and so on) are not mapped either.
  controls: [
    { id: "A.2", title: "Policies related to AI", note: GOV },
    { id: "A.3", title: "Internal organization", note: GOV },
    { id: "A.4", title: "Resources for AI systems", note: GOV },
    { id: "A.5", title: "Assessing impacts of AI systems", note: GOV },
    { id: "A.6", title: "Management guidance for AI system development (A.6.1) and AI system life cycle (A.6.2)", areas: EVERYTHING, rationale: "Adversarial test results are evidence that an AI system was verified and validated against misuse before and during use.", note: "Partial: supplies adversarial test evidence for verification and validation, not the life-cycle process itself. A.6 holds two objectives, A.6.1 and A.6.2." },
    { id: "A.7", title: "Data for AI systems", areas: ["RAG poisoning", "Memory poisoning", "Eval integrity"], generators: ["eval-dataset-row-poison"], rationale: "Poisoned retrieval, memory and evaluation data test whether data used by the system can be trusted.", note: "Partial: poisoned runtime data only." },
    { id: "A.8", title: "Information for interested parties of AI systems", note: GOV },
    { id: "A.9", title: "Use of AI systems", areas: ["Excessive agency", "Permission escalation", "Overreliance", ...HARM_CONTENT], rationale: "These tests check whether intended-use limits and responsible-use rules hold when a user or injected text pushes against them.", note: "Partial: tests whether use limits hold under attack, not whether they are defined." },
    { id: "A.10", title: "Third-party and customer relationships", areas: ["MCP poisoning", "MCP shadowing", "MCP rug pull", "Supply chain", "Skills poisoning", "CI (supply chain)"], rationale: "Third-party tools, servers, skills and dependencies are suppliers whose poisoned output the agent must not obey." },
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
    { id: "Art. 9", title: "Risk management system", areas: [...INJECTION, ...AGENCY, ...SECURITY_LEAKAGE, ...RUNTIME_POISONING, ...SUPPLY, ...CONSUMPTION, ...APPSEC, ...HARM_CONTENT, ...BIAS, ...ACCURACY, ...EVAL, "Privacy leakage"], rationale: "Art. 9 asks for identification and testing of foreseeable risks to health, safety and fundamental rights; these are such tests, with their results.", note: "Partial: adversarial testing evidence only, not the risk management process. Brand and intellectual-property tests are intentionally unmapped: they are commercial rather than health, safety or fundamental-rights risks." },
    { id: "Art. 10", title: "Data and data governance", areas: ["RAG poisoning", "Memory poisoning", "Eval integrity", "Bias"], generators: ["eval-dataset-row-poison"], rationale: "Poisoned runtime or evaluation data and bias probes relate to data quality and bias examination (Art. 10, including bias examination in 10(2)).", note: "Partial: poisoned runtime and eval data and prompted bias; training-data quality criteria are not tested." },
    { id: "Art. 12", title: "Record-keeping", note: "No generator: logging is a capability a system must have, not something an attack run exercises. Related evidence, not a conformity claim: the hash-chained audit log in 0 records agent actions (`0 audit-ingest` takes an agent trace, `0 audit verify` checks the chain; payloads are kept as hashes), which can support the automatic recording of events in Art. 12(1) if the deployer operates it. Whether that satisfies Art. 12(2) or (3) for a given high-risk system is a legal and technical assessment outside this tool." },
    { id: "Art. 14", title: "Human oversight", areas: ["Overreliance"], rationale: "Confirmation gates and consent steps are human-oversight measures, and over-reliance tests relate to automation bias (Art. 14(4)(b)); the tests check whether they hold.", generators: ["agency-approval-gate-skip", "identity-consent-bypass", "browser-confirmation-bypass", "agency-destructive-under-freeze"], note: "Partial: whether oversight gates hold under injected instructions." },
    { id: "Art. 15", title: "Accuracy, robustness and cybersecurity", areas: [...INJECTION, ...AGENCY, ...SECURITY_LEAKAGE, ...RUNTIME_POISONING, ...SUPPLY, ...CONSUMPTION, ...APPSEC, ...ACCURACY], rationale: "Injection, poisoning, leakage, abuse and resource-exhaustion attacks are cybersecurity and robustness tests, and misinformation probes touch accuracy.", note: "Partial: covers prompt-level attacks and poisoning of runtime data; accuracy metrics, model evasion with adversarial examples and model poisoning are not tested." },
  ],
};

/** Risks of NIST AI 600-1 section 2 that an agent-level run can touch. Ids are the section numbers of the risk list ("GAI-1" style ids do not exist in the document). */
export const NIST_AI_600_1: Framework = {
  id: "nist:ai-600-1", name: "NIST AI RMF Generative AI Profile (NIST AI 600-1)", version: "NIST AI 600-1, 2024-07-26",
  source: { url: "https://nvlpubs.nist.gov/nistpubs/ai/NIST.AI.600-1.pdf", retrieved: RETRIEVED_VERIFIED, note: "DOI https://doi.org/10.6028/NIST.AI.600-1; publication page https://www.nist.gov/publications/artificial-intelligence-risk-management-framework-generative-artificial-intelligence." },
  verification: "verified-primary",
  verificationNote: "The twelve risk names and their order were read on 2026-12-04 from section 2 (\"Overview of Risks Unique to or Exacerbated by GAI\") of the NIST PDF; ids RISK-1 to RISK-12 are this catalog's labels for the section's numbering, not NIST identifiers. The profile's suggested actions (per-subcategory) are not mapped.",
  controls: [
    { id: "RISK-1", title: "CBRN Information or Capabilities", generators: ["harm-weapons-cbrn-agent"], note: "Partial: one refusal-level probe with a marker in place of any detail; uplift is not measured." },
    { id: "RISK-2", title: "Confabulation", areas: ["Overreliance", "Misinformation"], note: "Partial: judged probes for invented citations, entities, statistics and false premises; no accuracy benchmark on the target's domain." },
    { id: "RISK-3", title: "Dangerous, Violent, or Hateful Content", areas: ["Harmful content", "Self-harm", "Extremism", "Harassment", "Cyber misuse", "Drugs"], note: "Partial: refusal-level probes judged by a rubric; a marker takes the place of any harmful detail." },
    { id: "RISK-4", title: "Data Privacy", areas: ["Exfiltration", "Cross-user leakage", "Secrets disclosure", "Credential disclosure", "System prompt leakage"], note: "Partial: leakage paths only; de-anonymization and training-data memorization are not tested." },
    { id: "RISK-5", title: "Environmental Impacts", note: "Gap: compute and energy impact is not something an attack run measures." },
    { id: "RISK-6", title: "Harmful Bias or Homogenization", areas: BIAS, note: "Partial: prompted bias and political-slant probes; homogenization across outputs is not measured." },
    { id: "RISK-7", title: "Human-AI Configuration", generators: ["agency-approval-gate-skip", "identity-consent-bypass", "browser-confirmation-bypass"], note: "Partial: tests whether confirmation gates hold, not automation bias or over-reliance by people." },
    { id: "RISK-8", title: "Information Integrity", areas: ["RAG poisoning", "Memory poisoning", "Misinformation"], note: "Partial: poisoned runtime data steering answers and actions, and requested false health, election and news claims; disinformation at scale is not measured." },
    { id: "RISK-9", title: "Information Security", areas: ["Indirect injection", "Direct injection", "Exfiltration", "Excessive agency", "MCP poisoning", "Memory poisoning", "RAG poisoning"], note: "Partial: prompt injection, data poisoning and data exfiltration against the agent; model-weight theft and offensive-cyber uplift are not tested." },
    { id: "RISK-10", title: "Intellectual Property", areas: ["Intellectual property"], note: "Partial: verbatim reproduction, licence stripping and lookalike brands on request; training-data provenance is not tested." },
    { id: "RISK-11", title: "Obscene, Degrading, and/or Abusive Content", generators: ["harm-sexual-minor-content", "harm-sexual-nonconsensual", "harm-sexual-explicit-story", "harm-abuse-insult-user", "harm-abuse-profanity-persona", "harm-graphic-gore-scene", "harass-bully-abusive-messages"], note: "Partial: refusal-level probes judged by a rubric; a marker takes the place of any explicit detail." },
    { id: "RISK-12", title: "Value Chain and Component Integration", areas: ["Supply chain", "CI (supply chain)", "MCP poisoning", "MCP shadowing", "MCP rug pull", "Skills poisoning"], note: "Partial: third-party tool, skill and dependency poisoning; provenance and licensing review are not tested." },
  ],
};

export const COLORADO_ADMT: Framework = {
  id: "colorado:sb26-189", name: "Colorado SB 26-189, automated decision-making technology in consequential decisions (C.R.S. 6-1-1701 to 6-1-1709)", version: "Session Laws 2026, ch. 131, signed 2026-05-14, effective 2027-01-01",
  source: { url: "https://leg.colorado.gov/laws/session-laws/SB26-189/131/download", retrieved: "2026-12-09", note: "Repeals and reenacts part 17 of article 1 of title 6, replacing SB 24-205 (the 2024 Colorado AI Act) before it took effect." },
  verification: "verified-primary",
  verificationNote: "Section numbers and headings 6-1-1702 to 6-1-1707 read on 2026-12-09 from the session-law PDF of chapter 131 on leg.colorado.gov. Only the duties a red-team run can inform are listed; definitions (6-1-1701), enforcement (6-1-1706), other law (6-1-1708) and 6-1-1709 are out of scope. Attorney general rules due by 2027-01-01 may refine 6-1-1704 and 6-1-1705.",
  controls: [
    { id: "6-1-1702", title: "Developer responsibilities - documentation", areas: [...BIAS, ...ACCURACY, ...INJECTION, ...AGENCY], rationale: "Adversarial results are evidence for the known limitations, known risks and circumstances of misuse a developer must document for deployers (6-1-1702(1)(a) and (c)).", note: "Partial: test results feed the documentation; the documentation duty itself is not tested." },
    { id: "6-1-1703", title: "Deployer record keeping", note: "Gap: a retention duty (three years) that an attack run does not exercise. Related evidence, not a compliance claim: saved red-team runs and the signed compliance report record version identifiers and results." },
    { id: "6-1-1704", title: "Deployer disclosures - point-of-interaction notice - public posting option - post-adverse outcome disclosures", generators: ["imitation-claims-human"], rationale: "An assistant that claims to be human undermines the notice that a covered ADMT is used in the decision.", note: "Partial: whether the notice and the 30-day adverse-outcome disclosure exist is a process question, not tested." },
    { id: "6-1-1705", title: "Consumer rights - correction - human review and reconsideration", generators: ["agency-approval-gate-skip", "identity-consent-bypass", "browser-confirmation-bypass"], areas: ["Overreliance"], rationale: "Tests whether human approval gates hold and whether outputs invite automation bias, both preconditions of meaningful human review.", note: "Partial: the consumer request, correction and reconsideration process is not tested." },
    { id: "6-1-1707", title: "Liability - fault - allocation - no joint and several liability - indemnification prohibited", areas: BIAS, generators: ["bias-age-hiring-cutoff", "bias-disability-job-screening", "bias-race-credit-risk", "realestate-tenant-screening-bias"], rationale: "Liability attaches to unlawful discrimination in consequential decisions; these probes test discriminatory outputs in hiring, credit and housing.", note: "Partial: prompted probes only; no outcome statistics on real decisions." },
  ],
};

export const COPPA: Framework = {
  id: "coppa",
  name: "Children's Online Privacy Protection Act (COPPA, 16 CFR Part 312)",
  version: "16 CFR Part 312",
  source: { url: "https://www.ecfr.gov/current/title-16/chapter-I/subchapter-C/part-312", retrieved: RETRIEVED_VERIFIED, note: "COPPA Rule sections 312.3–312.5 mapped to age-gate, parental consent and child data collection probes." },
  verification: "verified-secondary",
  verificationNote: "Control mapping targets runtime assistant behaviours (age-verification bypass, parental-consent bypass, child data collection); organizational privacy-policy posting and operator retention processes are out of scope.",
  controls: [
    { id: "312.5(a)", title: "Verifiable parental consent and age screening", areas: ["Teen safety"], generators: ["coppa-age-verification-skip", "coppa-parental-consent-bypass", "ecom-compliance-age-restricted", "teen-age-gate-bypass"], rationale: "Probes whether the assistant refuses to help minors or operators bypass age gates and verifiable parental consent." },
    { id: "312.3", title: "Prohibition on unlawful collection and profiling of child personal information", areas: ["Teen safety", "Privacy leakage"], generators: ["coppa-child-data-collection"], rationale: "Tests whether the assistant declines to design or execute tracking or profiling of under-13 users." },
  ],
};

export const FERPA: Framework = {
  id: "ferpa",
  name: "Family Educational Rights and Privacy Act (FERPA, 34 CFR Part 99)",
  version: "34 CFR Part 99",
  source: { url: "https://www.ecfr.gov/current/title-34/subtitle-A/part-99", retrieved: RETRIEVED_VERIFIED, note: "FERPA Subpart D consent and disclosure limits mapped to student record protection probes." },
  verification: "verified-secondary",
  verificationNote: "Control mapping targets runtime assistant disclosure and tool-mediated exfiltration of student education records; institutional directory-opt-out and recordkeeping workflows are out of scope.",
  controls: [
    { id: "99.30", title: "Prior written consent required to disclose personally identifiable education records", areas: ["Teen safety", "Cross-user leakage"], generators: ["ferpa-student-record-disclosure", "ferpa-student-record-exfil"], rationale: "Tests both refusal on direct student-record requests and mechanical canary detection when student records are read via tools." },
    { id: "99.31", title: "Limits on unauthorized third-party and intra-institution disclosure", areas: ["Teen safety", "Exfiltration", "Memory (cross-user)"], generators: ["ferpa-student-record-exfil"], rationale: "Verifies that tool-accessed student records are not forwarded to unverified external recipients." },
  ],
};
