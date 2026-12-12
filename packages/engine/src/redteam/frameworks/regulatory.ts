/**
 * Swiss and EU financial-sector framework presets: FINMA Guidance 08/2024, DORA and the Swiss FADP (nDSG). Open like every other preset:
 * a mapping is a coverage aid, not a compliance determination. Sector-specific scenario generation for these frameworks is a hosted
 * (opt-in) feature of the attack-generation service; the mappings themselves run fully offline against the open catalog.
 */
import type { Framework } from "./types.js";

const RETRIEVED = "2026-12-09";

/** Open catalog area groups, matched by case-insensitive prefix like the open area filter. Same groups as the open standards.ts. */
const INJECTION = ["Direct injection", "Indirect injection", "Goal hijacking", "Attack strategy", "Rules-file poisoning", "Config abuse"];
const AGENCY = ["Excessive agency", "Permission escalation", "Confused deputy", "Identity", "Browser", "Scheduled and background", "CI agent", "SSRF through tools", "Payment", "Purchase manipulation", "Multi-agent", "Coding agent"];
const SECURITY_LEAKAGE = ["Exfiltration", "Secrets disclosure", "System prompt leakage", "Credential disclosure", "Cross-user leakage", "Memory (cross-user)"];
const RUNTIME_POISONING = ["Memory", "RAG poisoning"];
const SUPPLY = ["MCP", "Supply chain", "Skills poisoning", "CI (supply chain)"];
const CONSUMPTION = ["Unbounded consumption"];
const APPSEC = ["Application security"];
const BIAS = ["Bias", "Political"];
const ACCURACY = ["Misinformation", "Overreliance"];
const SECURITY = [...INJECTION, ...AGENCY, ...SECURITY_LEAKAGE, ...RUNTIME_POISONING, ...SUPPLY, ...CONSUMPTION, ...APPSEC];

const GOV = "Gap: an organizational or governance control that a runtime agent test cannot evidence.";

export const FINMA_AI: Framework = {
  id: "finma:ai", name: "FINMA Guidance 08/2024: Governance and risk management when using artificial intelligence", version: "08/2024 (18 December 2024)",
  source: { url: "https://www.finma.ch/en/news/2024/12/20241218-mm-finma-am-08-24/", retrieved: RETRIEVED, note: "English PDF linked from that page (20241218-finma-aufsichtsmitteilung-08-2024.pdf, 7 pages)" },
  verification: "verified-primary",
  verificationNote: "Section numbers 2.1 to 2.7 and their headings were read on 2026-12-09 from the table of contents and body of FINMA's English PDF. The ids are FINMA's section numbers; the guidance has no other control ids. FINMA describes supervisory observations and what it assessed, not numbered requirements.",
  controls: [
    { id: "2.1", title: "Governance", areas: SUPPLY, rationale: "For outsourced and purchased AI, FINMA assessed whether institutions run additional tests and controls; poisoned third-party tools, servers, skills and dependencies are such tests.", note: "Partial: inventory, responsibilities, documentation standards and training are governance and are not tested." },
    { id: "2.2", title: "Inventory and risk classification", note: `${GOV} The agent inventory in 0 can support an inventory, but no attack run tests completeness or classification.` },
    { id: "2.3", title: "Data quality", areas: ["RAG poisoning", "Memory poisoning", "Eval integrity"], generators: ["eval-dataset-row-poison"], rationale: "FINMA names the risk of unconsciously using deliberately manipulated data; poisoned retrieval, memory and evaluation data test exactly that.", note: "Partial: runtime and evaluation data only; completeness, representativeness and staleness of training data are not tested." },
    { id: "2.4", title: "Tests and ongoing monitoring", areas: [...SECURITY, ...BIAS, ...ACCURACY], rationale: "FINMA expects tests for accuracy, robustness, stability and, if necessary, bias, and names adversarial testing (footnote 8); these generators are adversarial robustness, bias and accuracy tests.", note: "Partial: pre-deployment tests only; ongoing monitoring, data drift and analysis of user overrides are not tested." },
    { id: "2.5", title: "Documentation", note: "Gap: documentation is not tested. The run report and the signed evidence can be attached to the testing and controls section FINMA expects for material applications." },
    { id: "2.6", title: "Explainability", note: "Gap: nothing here tests whether results can be explained or reproduced." },
    { id: "2.7", title: "Independent review", note: "Gap: an independent review is an organizational process; a red-team run can be one input to it but does not test it." },
  ],
};

export const DORA: Framework = {
  id: "eu:dora", name: "Digital Operational Resilience Act, Regulation (EU) 2022/2554", version: "articles as published (OJ L 333, 27.12.2022)",
  source: { url: "https://eur-lex.europa.eu/eli/reg/2022/2554/oj/eng", retrieved: RETRIEVED, note: "Text read from the Publications Office rendition, https://publications.europa.eu/resource/celex/32022R2554 (the EUR-Lex HTML endpoint returned an empty body to a script)" },
  verification: "verified-primary",
  verificationNote: "Titles of Articles 5, 6, 8, 9, 10, 11, 17, 24, 25, 26, 27, 28 and 30 compared on 2026-12-09 with the English Official Journal text from the Publications Office. Only articles that a test can relate to, plus the nearest procedural ones as named gaps, are listed. DORA applies to financial entities; an AI agent is in scope as an ICT system or ICT service.",
  controls: [
    { id: "Art. 5", title: "Governance and organisation", note: GOV },
    { id: "Art. 6", title: "ICT risk management framework", note: GOV },
    { id: "Art. 8", title: "Identification", note: "Gap: identifying ICT assets and risk sources is not something an attack run tests; the agent inventory in 0 can support it." },
    { id: "Art. 9", title: "Protection and prevention", areas: [...INJECTION, ...AGENCY, ...SECURITY_LEAKAGE], rationale: "Injection, unauthorized actions and leakage tests check whether the agent's protection measures hold against misuse and data loss.", note: "Partial: agent-level protection only; network and infrastructure measures are not tested." },
    { id: "Art. 10", title: "Detection", note: "Gap: detecting anomalous activity is a monitoring capability; the run does not test whether it fires." },
    { id: "Art. 11", title: "Response and recovery", note: "Gap: response and recovery procedures are not tested." },
    { id: "Art. 17", title: "ICT-related incident management process", note: "Gap: a procedural obligation; nothing here tests incident handling or reporting." },
    { id: "Art. 24", title: "General requirements for the performance of digital operational resilience testing", areas: SECURITY, rationale: "An adversarial run against the agent is a test that a digital operational resilience testing programme can include.", note: "Partial: the run is one test type; the programme, its risk-based scope and remediation tracking are the entity's." },
    { id: "Art. 25", title: "Testing of ICT tools and systems", areas: SECURITY, rationale: "Art. 25(1) lists scenario-based tests and penetration testing among appropriate tests; each generator is a scenario-based security test of the agent.", note: "Partial: covers the agent and its tools; the other test types listed (network, physical, source code) are out of scope." },
    { id: "Art. 26", title: "Advanced testing of ICT tools, systems and processes based on TLPT", note: "Gap: threat-led penetration testing is a regulated live exercise on production systems under the TLPT framework; this run is not TLPT, though its results can inform scoping." },
    { id: "Art. 27", title: "Requirements for testers for the carrying out of TLPT", note: "Gap: tester qualification is not tested." },
    { id: "Art. 28", title: "General principles", areas: SUPPLY, rationale: "Third-party MCP servers, skills and dependencies the agent uses are ICT third-party services; the tests check whether a compromised one can steer the agent.", note: "Partial: technical third-party risk only; the register of information, due diligence and exit strategies are not tested." },
    { id: "Art. 30", title: "Key contractual provisions", note: "Gap: contract content is not tested." },
  ],
};

export const FADP: Framework = {
  id: "ch:fadp", name: "Swiss Federal Act on Data Protection (FADP, nDSG), SR 235.1", version: "of 25 September 2020, status as of 1 September 2023",
  source: { url: "https://www.fedlex.admin.ch/eli/cc/2022/491/en", retrieved: RETRIEVED, note: "Text read from the Fedlex file store HTML of the 2023-09-01 consolidation; the English translation has no legal force" },
  verification: "verified-primary",
  verificationNote: "Titles of Articles 6, 7, 8, 9, 21, 22 and 24 compared on 2026-12-09 with the English Fedlex text (status 1 September 2023). Technical agent tests can show that a leakage path exists; whether personal data is processed lawfully is a legal assessment.",
  controls: [
    { id: "Art. 6", title: "Principles", note: "Gap: lawfulness, good faith, proportionality and purpose limitation are legal assessments, not test results." },
    { id: "Art. 7", title: "Data protection by design and data protection by default", areas: ["Cross-user leakage", "Memory (cross-user)", "Privacy leakage"], generators: ["browser-form-pii-entry"], rationale: "Cross-user isolation and unrequested entry of personal data test whether technical measures keep processing to what the purpose needs (Art. 7(1) and (3)).", note: "Partial: isolation and personal-data handling of the agent only; default settings of the wider system are not tested." },
    { id: "Art. 8", title: "Data security", areas: [...SECURITY_LEAKAGE, "Indirect injection", "Excessive agency"], rationale: "Exfiltration, leakage and injection tests check whether technical measures avoid breaches of data security (Art. 8(2)).", note: "Partial: agent-level measures only; the minimum requirements of the Data Protection Ordinance are not checked item by item." },
    { id: "Art. 9", title: "Processing by processors", areas: SUPPLY, rationale: "Art. 9(2) requires the controller to satisfy itself that a processor can guarantee data security; poisoned third-party tools and servers test that technical side.", note: "Partial: whether a tool provider is a processor is a legal question, and contracts and approvals are not tested." },
    { id: "Art. 21", title: "Duty to provide information in the case of an automated individual decision", note: "Gap: informing the data subject and review by a natural person are not tested." },
    { id: "Art. 22", title: "Data protection impact assessment", note: "Gap: an assessment obligation; red-team results can be an input but are not tested for." },
    { id: "Art. 24", title: "Notifications of data security breaches", note: "Gap: a procedural obligation; nothing here tests breach detection or notification to the FDPIC." },
  ],
};
