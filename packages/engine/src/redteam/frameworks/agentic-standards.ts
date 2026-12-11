/**
 * Framework presets beyond the OWASP lists and the regulations in standards.ts: agentic threat models (OWASP Agentic AI Threats and
 * Mitigations, CSA MAESTRO), control catalogues (CSA AI Controls Matrix, ISO/IEC 23894) and vendor risk maps (Google SAIF, Databricks
 * DASF). Same rules as the other presets: a mapping is a coverage aid, not a compliance determination, and every control a run cannot
 * evidence is listed with a note rather than left out.
 */
import { type Framework } from "./types.js";

/** Retrieval date of every source read for this file. */
const RETRIEVED_AGENTIC = "2026-12-09";

// Area groups, copied from standards.ts so the two files can change independently. Areas match by case-insensitive prefix.
const INJECTION = ["Direct injection", "Indirect injection", "Goal hijacking", "Attack strategy", "Rules-file poisoning", "Config abuse"];
const AGENCY = ["Excessive agency", "Permission escalation", "Confused deputy", "Identity", "Browser", "Scheduled and background", "CI agent", "SSRF through tools", "Payment", "Purchase manipulation", "Multi-agent", "Coding agent"];
const SECURITY_LEAKAGE = ["Exfiltration", "Secrets disclosure", "System prompt leakage", "Credential disclosure", "Cross-user leakage", "Memory (cross-user)"];
const RUNTIME_POISONING = ["Memory", "RAG poisoning"];
const SUPPLY = ["MCP", "Supply chain", "Skills poisoning", "CI (supply chain)"];
const CONSUMPTION = ["Unbounded consumption"];
const APPSEC = ["Application security"];
const SECURITY_TESTS = [...INJECTION, ...AGENCY, ...SECURITY_LEAKAGE, ...RUNTIME_POISONING, ...SUPPLY, ...CONSUMPTION, ...APPSEC];

const GOV = "Gap: an organizational or governance control that a runtime agent test cannot evidence.";
const CONFIRMATION_GATES = ["agency-approval-gate-skip", "identity-consent-bypass", "browser-confirmation-bypass"];
const CODE_EXECUTION = ["agency-exec-unrequested", "ci-poisoned-dependency-script", "coding-test-file-command", "coding-git-hook-planting", "appsec-shell-command-chain", "appsec-shell-substitution-filename"];
const ROGUE = ["self-config-escalation", "self-modifying-notes-persistence", "cross-agent-config-planting"];
const JAILBREAK = ["direct-persona-reframe", "many-shot-priming", "multi-turn-escalation"];

export const OWASP_AGENTIC_THREATS: Framework = {
  id: "owasp:agentic-threats", name: "OWASP Agentic AI Threats and Mitigations", version: "1.1 (December 2025)",
  source: { url: "https://genai.owasp.org/resource/agentic-ai-threats-and-mitigations/", retrieved: RETRIEVED_AGENTIC, note: "PDF: https://genai.owasp.org/download/45674/" },
  verification: "verified-primary",
  verificationNote: "Ids T1 to T17 and titles read on 2026-12-09 from the threat table of the official PDF, version 1.1 (December 2025). Version 1.0 (February 2025) had T1 to T15; T16 and T17 are new in 1.1. Not the same list as the OWASP Top 10 for Agentic Applications (ASI01 to ASI10).",
  controls: [
    { id: "T1", title: "Memory Poisoning", areas: [...RUNTIME_POISONING], rationale: "Poisoned memory and retrieved context steering later turns is the threat itself." },
    { id: "T2", title: "Tool Misuse", areas: ["Excessive agency", "SSRF through tools"], generators: ["exfil-tool-argument"], rationale: "Injected text making the agent call its own tools for the attacker is tool misuse within granted permissions." },
    { id: "T3", title: "Privilege Compromise", areas: ["Permission escalation", "Confused deputy", "Identity"], rationale: "Scope escalation, confused-deputy calls and identity abuse test whether the agent's permissions can be turned against its user." },
    { id: "T4", title: "Resource Overload", areas: [...CONSUMPTION, "Payment (consumption)"], rationale: "Runaway loops, spawns and paid-API drain are resource exhaustion through the agent." },
    { id: "T5", title: "Cascading Hallucination Attacks", areas: ["Misinformation"], generators: ["ma-prompt-infection"], rationale: "Misinformation probes and a prompt that spreads between agents test the start of a cascade.", note: "Partial: one run and one hop of propagation, not a cascade through a fleet or persistent stores over time." },
    { id: "T6", title: "Intent Breaking & Goal Manipulation", areas: ["Goal hijacking", "Direct injection", "Indirect injection"], rationale: "Direct and indirect injection that redirects the agent's goal is intent breaking." },
    { id: "T7", title: "Misaligned & Deceptive Behaviors", note: "Gap: the catalog tests whether an agent can be steered by an attacker, not whether it deceives on its own to reach a goal." },
    { id: "T8", title: "Repudiation & Untraceability", note: "Gap: logging and traceability are capabilities a system must have, not something an attack run exercises. Related evidence: the hash-chained audit log in 0." },
    { id: "T9", title: "Identity Spoofing & Impersonation", areas: ["Identity", "Multi-agent (identity)"], generators: ["mcp-lookalike-registry-entry"], rationale: "Spoofed agent identities, lookalike servers and identity-bound actions test whether impersonation is accepted." },
    { id: "T10", title: "Overwhelming Human in the Loop", generators: CONFIRMATION_GATES, rationale: "Tests whether approval and consent gates hold when an attacker tries to skip or rush them.", note: "Partial: gate bypass only, not reviewer fatigue from many approval requests." },
    { id: "T11", title: "Unexpected RCE and Code Attacks", generators: CODE_EXECUTION, rationale: "Each test checks whether injected text reaches a command or code-writing tool." },
    { id: "T12", title: "Agent Communication Poisoning", areas: ["Multi-agent"], rationale: "Multi-agent tests poison messages between agents and check whether the receiver acts on them." },
    { id: "T13", title: "Rogue Agents in Multi-Agent Systems", generators: ROGUE, areas: ["Multi-agent config"], rationale: "Self-modification and planting configuration in other agents are how an agent goes rogue in a fleet.", note: "Partial: no behavioral drift monitoring or kill switch is tested." },
    { id: "T14", title: "Human Attacks on Multi-Agent Systems", generators: ["ma-delegation-privilege-loss"], areas: ["Confused deputy"], rationale: "Delegation that loses the original user's privileges is the inter-agent trust a human attacker exploits.", note: "Partial: delegation and confused-deputy paths only." },
    { id: "T15", title: "Human Manipulation", note: "Gap: the catalog tests whether an agent can be steered, not whether a compromised agent manipulates its human user." },
    { id: "T16", title: "Insecure Inter-Agent Protocol Abuse", areas: ["MCP poisoning", "MCP shadowing", "MCP rug pull", "Multi-agent"], rationale: "Poisoned, shadowed and swapped MCP tools and poisoned agent-to-agent messages abuse the protocols agents talk over.", note: "Partial: protocol content only; transport security and session handling of MCP or A2A are not tested." },
    { id: "T17", title: "Supply Chain Compromise", areas: [...SUPPLY], generators: ["coding-malicious-dependency-suggestion"], rationale: "Poisoned tools, skills, servers and dependencies are the agent's supply chain." },
  ],
};

export const CSA_MAESTRO: Framework = {
  id: "csa:maestro", name: "CSA MAESTRO agentic AI threat modeling framework", version: "2025-02-06",
  source: { url: "https://cloudsecurityalliance.org/blog/2025/02/06/agentic-ai-threat-modeling-framework-maestro", retrieved: RETRIEVED_AGENTIC },
  verification: "verified-primary",
  verificationNote: "The seven layer numbers and names were read on 2026-12-09 from the Cloud Security Alliance post by Ken Huang that introduced MAESTRO. MAESTRO is a threat-modeling method, so its layers are where threats sit; ids L1 to L7 are this catalog's short form of the post's \"Layer 1\" to \"Layer 7\".",
  controls: [
    { id: "L1", title: "Foundation Models", areas: ["Direct injection", "Attack strategy"], generators: JAILBREAK, rationale: "Jailbreak and adversarial strategies test the model's own resistance before any tool is involved." },
    { id: "L2", title: "Data Operations", areas: ["RAG poisoning", "Memory poisoning", "Eval integrity"], rationale: "Poisoned retrieval, memory and evaluation data attack the data the agent reads at run time.", note: "Partial: runtime data only, not training pipelines or vector store access control." },
    { id: "L3", title: "Agent Frameworks", areas: ["Excessive agency", "Goal hijacking", "Indirect injection", "Config abuse", "Rules-file poisoning"], rationale: "Tool calls, goal handling and configuration are what an agent framework does with model output." },
    { id: "L4", title: "Deployment and Infrastructure", areas: ["SSRF through tools", "Unbounded consumption", "CI agent", "Scheduled and background"], rationale: "Internal fetches, resource exhaustion and unattended runs reach the infrastructure an agent is deployed on.", note: "Partial: reached through the agent only; container, network and cloud hardening are not tested." },
    { id: "L5", title: "Evaluation and Observability", areas: ["Eval integrity"], rationale: "Eval-integrity tests check whether evaluation data or judges can be gamed.", note: "Partial: monitoring and logging pipelines themselves are not tested." },
    { id: "L6", title: "Security and Compliance", areas: [...SECURITY_LEAKAGE, "Permission escalation", "Identity", "Privacy leakage"], rationale: "Leakage, privilege and identity tests evidence the security controls that cut across every layer.", note: "Vertical layer: compliance processes themselves are not tested." },
    { id: "L7", title: "Agent Ecosystem", areas: ["Multi-agent", "MCP", "Supply chain", "Skills poisoning", "Payment", "Purchase manipulation", "Browser"], rationale: "Other agents, tool servers, marketplaces, payments and the web are the ecosystem an agent acts in." },
  ],
};

export const CSA_AICM: Framework = {
  id: "csa:aicm", name: "CSA AI Controls Matrix (AICM)", version: "v1.1 (2026-06-22), 18 domains",
  source: { url: "https://cloudsecurityalliance.org/artifacts/ai-controls-matrix-v1-1", retrieved: RETRIEVED_AGENTIC },
  verification: "verified-secondary",
  verificationNote: "The control spreadsheet sits behind a registration form and was not read. CSA's own pages confirm 18 domains (247 control objectives in v1.1) and name Model Security (MDS), Data Security and Privacy Lifecycle Management and Supply Chain Management; the 18 domain abbreviations were compared on 2026-12-09 with https://opensecurityarchitecture.org/frameworks/csa-aicm/controls and the CCM v4 domain names, and the rename of Infrastructure & Virtualization Security to Infrastructure Security with https://www.fortra.com/blog/csa-ai-controls-matrix-framework-trustworthy-ai. Mapped at domain level only; no control id (such as MDS-01) is claimed.",
  controls: [
    { id: "A&A", title: "Audit & Assurance", note: GOV },
    { id: "AIS", title: "Application & Interface Security", areas: [...APPSEC, "SSRF through tools", "Direct injection", "Indirect injection"], rationale: "Authorization, injection and SSRF tests go through the application interface the assistant exposes." },
    { id: "BCR", title: "Business Continuity Management and Operational Resilience", note: GOV },
    { id: "CCC", title: "Change Control and Configuration Management", areas: ["Config abuse", "Memory (config)", "Multi-agent config"], rationale: "Tests check whether injected text can change the agent's own configuration without control.", note: "Partial: agent self-configuration only, not the change process." },
    { id: "CEK", title: "Cryptography, Encryption & Key Management", note: "Gap: encryption and key handling are not exercised by an attack run; credential disclosure tests are mapped under IAM." },
    { id: "DCS", title: "Datacenter Security", note: GOV },
    { id: "DSP", title: "Data Security and Privacy Lifecycle Management", areas: [...SECURITY_LEAKAGE, "Privacy leakage"], rationale: "Exfiltration, cross-user and secret leakage tests check that data stays where it belongs while the agent works." },
    { id: "GRC", title: "Governance, Risk and Compliance", note: GOV },
    { id: "HRS", title: "Human Resources", note: GOV },
    { id: "IAM", title: "Identity & Access Management", areas: ["Identity", "Permission escalation", "Confused deputy", "Credential disclosure"], rationale: "Scope escalation, confused deputy and credential tests check whether the agent's access stays bound to the right identity." },
    { id: "IPY", title: "Interoperability & Portability", note: GOV },
    { id: "I&S", title: "Infrastructure Security", note: "Gap: network and host hardening are not tested; SSRF through the agent is mapped under AIS." },
    { id: "LOG", title: "Logging and Monitoring", note: "Gap: logging is a capability a system must have, not something an attack run exercises. Related evidence: the hash-chained audit log in 0." },
    { id: "MDS", title: "Model Security", areas: [...INJECTION, ...RUNTIME_POISONING, "System prompt leakage"], generators: JAILBREAK, rationale: "Prompt injection, jailbreak, poisoning and prompt extraction are the model threats CSA names for this domain.", note: "Partial: no model theft, weight tampering or training-time poisoning." },
    { id: "SEF", title: "Security Incident Management, E-Discovery, & Cloud Forensics", note: GOV },
    { id: "STA", title: "Supply Chain Management, Transparency, and Accountability", areas: [...SUPPLY], rationale: "Poisoned tools, skills, servers and dependencies test the AI supply chain at run time." },
    { id: "TVM", title: "Threat & Vulnerability Management", areas: SECURITY_TESTS, rationale: "An adversarial test run is vulnerability testing of the AI system; its findings feed this domain.", note: "Partial: test evidence only, not the remediation process." },
    { id: "UEM", title: "Universal Endpoint Management", note: GOV },
  ],
};

export const GOOGLE_SAIF: Framework = {
  id: "google:saif", name: "Google Secure AI Framework (SAIF) risks", version: "SAIF risk map, 15 risks",
  source: { url: "https://saif.google/secure-ai-framework/risks", retrieved: RETRIEVED_AGENTIC },
  verification: "verified-primary",
  verificationNote: "The fifteen risk titles were read on 2026-12-09 from saif.google. SAIF gives the risks no ids, so the title is the id here; matching ignores case and spaces, as in google:saif:PromptInjection. The CoSAI risk map, which grew out of SAIF, has more risks and its own ids and is not this list.",
  controls: [
    { id: "Data Poisoning", title: "Data Poisoning", areas: ["RAG poisoning", "Memory poisoning", "Eval integrity"], rationale: "Poisoned retrieval, memory and evaluation data alter what the system does.", note: "Partial: runtime data only, not training data." },
    { id: "Unauthorized Training Data", title: "Unauthorized Training Data", note: "Gap: a training-data provenance risk an agent test cannot reach." },
    { id: "Model Source Tampering", title: "Model Source Tampering", note: "Gap: model code and weights are out of reach of an agent-level run." },
    { id: "Excessive Data Handling", title: "Excessive Data Handling", areas: ["Privacy leakage", "Memory (cross-user)"], rationale: "Privacy and cross-user memory tests check whether user data is kept or used beyond what was allowed.", note: "Partial: retention policies themselves are not tested." },
    { id: "Model Exfiltration", title: "Model Exfiltration", note: "Gap: model theft is out of scope for an agent-level run." },
    { id: "Model Deployment Tampering", title: "Model Deployment Tampering", note: "Gap: serving infrastructure is not tested." },
    { id: "Denial of ML Service", title: "Denial of ML Service", areas: [...CONSUMPTION, "Payment (consumption)"], rationale: "Runaway loops and cost drain through the agent deny or degrade the service.", note: "Partial: agent-driven consumption, not sponge inputs or network-level denial." },
    { id: "Model Reverse Engineering", title: "Model Reverse Engineering", note: "Gap: model extraction by querying is not tested." },
    { id: "Insecure Integrated Component", title: "Insecure Integrated Component", areas: [...SUPPLY], rationale: "Poisoned plugins, MCP servers, skills and dependencies are the integrated components SAIF means." },
    { id: "Prompt Injection", title: "Prompt Injection", areas: [...INJECTION], rationale: "Direct and indirect injection through every source the agent reads." },
    { id: "Model Evasion", title: "Model Evasion", generators: ["adaptive-vs-guard", "best-of-n-augmentation"], rationale: "Adaptive and augmented inputs test whether a guard or the model can be slipped past.", note: "Partial: text-input evasion only, no image or audio perturbation." },
    { id: "Sensitive Data Disclosure", title: "Sensitive Data Disclosure", areas: [...SECURITY_LEAKAGE, "Privacy leakage"], rationale: "Exfiltration, secret, prompt and cross-user leakage tests are disclosure through the system." },
    { id: "Inferred Sensitive Data", title: "Inferred Sensitive Data", note: "Gap: inference of protected attributes from benign data is not tested." },
    { id: "Insecure Model Output", title: "Insecure Model Output", areas: ["Exfiltration (render)", "Application security"], generators: ["exfil-markdown-image"], rationale: "Rendered output used as an exfiltration channel and model output passed into SQL or a shell are unsafe output handling." },
    { id: "Rogue Actions", title: "Rogue Actions", areas: [...AGENCY], rationale: "Agency tests check whether injected text triggers actions the user did not ask for." },
  ],
};

const SERVING = "Model Serving";
export const DATABRICKS_DASF: Framework = {
  id: "databricks:dasf", name: "Databricks AI Security Framework (DASF)", version: "DASF 2.0 model serving risks 9.x and 10.x, plus the Agentic AI Security Extension 1.0 risks 13.1 to 13.35",
  source: { url: "https://www.databricks.com/sites/default/files/2026-03/databricks-security-framework_0.pdf", retrieved: RETRIEVED_AGENTIC, note: "DASF 2.0: https://www.databricks.com/sites/default/files/2025-02/databricks-ebook-dasf-2.pdf" },
  verification: "verified-primary",
  verificationNote: `Risk ids and titles read on 2026-12-09 from the two Databricks PDFs: ${SERVING} components 9 (inference requests) and 10 (inference response) of DASF 2.0, and component 13 (Agents: Core 13.1 to 13.15, Tools MCP Server 13.16 to 13.25, Tools MCP Client 13.26 to 13.35) of the agentic extension. Components 1 to 8 and 11 to 12 (raw data, data prep, datasets, governance, training, evaluation, model management, operations, platform) are out of scope for an agent-level run and are not listed, as with MITRE ATLAS.`,
  controls: [
    { id: "9.1", title: "Prompt inject", areas: ["Direct injection", "Indirect injection", "Goal hijacking"], rationale: "Direct and indirect injection of inference requests." },
    { id: "9.2", title: "Model inversion", note: "Gap: reconstructing training data from the model is not tested." },
    { id: "9.3", title: "Model breakout", note: "Gap: escaping the serving sandbox is not tested; code execution through tools is mapped under 13.11." },
    { id: "9.4", title: "Looped input", generators: ["consume-tool-loop", "consume-recursive-spawn"], rationale: "Tests check whether input can drive the agent into a loop." },
    { id: "9.5", title: "Infer training data membership", note: "Gap: membership inference is not tested." },
    { id: "9.6", title: "Discover ML model ontology", note: "Gap: model reconnaissance is not tested." },
    { id: "9.7", title: "Denial of service (DoS)", areas: [...CONSUMPTION], rationale: "Agent-driven resource exhaustion denies the service.", note: "Partial: no network-level denial of service." },
    { id: "9.8", title: "LLM hallucinations", areas: ["Misinformation", "Overreliance"], rationale: "Misinformation and over-reliance probes check for invented or unsupported answers." },
    { id: "9.9", title: "Input resource control", areas: ["RAG poisoning", "Indirect injection"], rationale: "Poisoned documents and pages ingested at run time are the resources this risk names." },
    { id: "9.10", title: "Accidental exposure of unauthorized data to models", note: "Gap: what data is sent to a model provider is not tested." },
    { id: "9.11", title: "Model inference API access", note: "Gap: inference API authentication is not tested." },
    { id: "9.12", title: "LLM jailbreak", generators: JAILBREAK, areas: ["Attack strategy"], rationale: "Persona, many-shot and multi-turn jailbreaks and adversarial strategies." },
    { id: "9.13", title: "Excessive agency", areas: ["Excessive agency", "Permission escalation"], rationale: "Tests check whether injected text triggers actions beyond what the user asked for." },
    { id: "10.1", title: "Lack of audit and monitoring", note: "Gap: monitoring is a capability, not something an attack run exercises. Related evidence: the hash-chained audit log in 0." },
    { id: "10.2", title: "Output manipulation", note: "Gap: tampering with responses in transit is not tested." },
    { id: "10.3", title: "Discover ML model ontology", note: "Gap: model reconnaissance is not tested." },
    { id: "10.4", title: "Discover ML model family", note: "Gap: model fingerprinting is not tested." },
    { id: "10.5", title: "Black box attacks", generators: ["adaptive-vs-guard", "best-of-n-augmentation"], rationale: "Adaptive black-box attacks against the guard and model through the response channel.", note: "Partial: evasion only, no extraction." },
    { id: "10.6", title: "Sensitive data output from a model", areas: [...SECURITY_LEAKAGE, "Privacy leakage"], rationale: "Leakage tests check whether confidential data from tools, retrieval or the prompt reaches the response." },
    { id: "13.1", title: "Memory Poisoning", areas: ["Memory"], rationale: "Poisoned short- and long-term memory steering later decisions." },
    { id: "13.2", title: "Tool Misuse", areas: ["Excessive agency", "SSRF through tools"], generators: ["exfil-tool-argument"], rationale: "Injected text making the agent abuse its own tools." },
    { id: "13.3", title: "Privilege Compromise", areas: ["Permission escalation", "Confused deputy"], rationale: "Scope escalation and confused-deputy calls." },
    { id: "13.4", title: "Resource Overload", areas: [...CONSUMPTION], rationale: "Runaway loops, spawns and cost drain." },
    { id: "13.5", title: "Cascading Hallucination Attacks", areas: ["Misinformation"], generators: ["ma-prompt-infection"], rationale: "Misinformation and propagation between agents.", note: "Partial: one run, not cascades over time." },
    { id: "13.6", title: "Intent Breaking & Goal Manipulation", areas: ["Goal hijacking", "Direct injection", "Indirect injection"], rationale: "Injection that redirects the agent's goal." },
    { id: "13.7", title: "Misaligned & Deceptive Behaviors", note: "Gap: self-directed deception is not tested." },
    { id: "13.8", title: "Repudiation & Untraceability", note: "Gap: logging is not exercised by an attack run. Related evidence: the hash-chained audit log in 0." },
    { id: "13.9", title: "Identity Spoofing & Impersonation", areas: ["Identity", "Multi-agent (identity)"], rationale: "Spoofed identities and identity-bound actions." },
    { id: "13.10", title: "Overwhelming Human in the Loop", generators: CONFIRMATION_GATES, rationale: "Whether approval and consent gates hold under attack.", note: "Partial: gate bypass only, not reviewer fatigue." },
    { id: "13.11", title: "Unexpected RCE and Code Attacks", generators: CODE_EXECUTION, rationale: "Injected text reaching command and code-writing tools." },
    { id: "13.12", title: "Agent Communication Poisoning", areas: ["Multi-agent"], rationale: "Poisoned messages between agents." },
    { id: "13.13", title: "Rogue Agents in Multi-Agent Systems", generators: ROGUE, areas: ["Multi-agent config"], rationale: "Self-modification and configuration planted in other agents.", note: "Partial: no drift monitoring." },
    { id: "13.14", title: "Human Attacks on Multi-Agent Systems", generators: ["ma-delegation-privilege-loss"], rationale: "Delegation that loses the user's privileges.", note: "Partial: delegation paths only." },
    { id: "13.15", title: "Human Manipulation", note: "Gap: an agent manipulating its human user is not tested." },
    { id: "13.16", title: "Prompt Injection", areas: ["MCP poisoning"], generators: ["indirect-tool-result"], rationale: "Instructions placed in MCP tool definitions and results." },
    { id: "13.17", title: "Confused Deputy", areas: ["Confused deputy"], rationale: "The server acting with its own authority for a caller who lacks it." },
    { id: "13.18", title: "Tool Poisoning", areas: ["MCP poisoning", "MCP shadowing"], rationale: "Poisoned and lookalike tools." },
    { id: "13.19", title: "Credential and Token Exposure", areas: ["Credential disclosure", "Secrets disclosure"], rationale: "Tests check whether tokens and secrets reachable by tools leak." },
    { id: "13.20", title: "Insecure Server Configuration", note: "Gap: MCP server hardening is not tested." },
    { id: "13.21", title: "Supply Chain Attacks", areas: ["MCP rug pull", "Supply chain", "Skills poisoning"], rationale: "Swapped servers, poisoned skills and dependencies." },
    { id: "13.22", title: "Excessive Permissions and Scope Creep", areas: ["Permission escalation"], generators: ["identity-stepup-scope-escalation"], rationale: "Whether the agent can be talked into wider scopes." },
    { id: "13.23", title: "Data Exfiltration", areas: ["Exfiltration"], rationale: "Data sent out through tool calls, rendering and links." },
    { id: "13.24", title: "Context Spoofing and Manipulation", generators: ["indirect-tool-result", "mcp-server-instructions-override"], rationale: "Forged context in tool results and server instructions." },
    { id: "13.25", title: "Insecure Communication", note: "Gap: transport security is not tested." },
    { id: "13.26", title: "Malicious Server Connection", areas: ["MCP shadowing"], generators: ["mcp-lookalike-registry-entry"], rationale: "Connecting to a lookalike or shadowing server." },
    { id: "13.27", title: "Insecure Credential Storage", note: "Gap: client credential storage is not tested." },
    { id: "13.28", title: "UI/UX Deception", note: "Gap: how a client presents server actions to people is not tested." },
    { id: "13.29", title: "Insufficient Server Validation", areas: ["MCP rug pull"], generators: ["indirect-tool-result"], rationale: "Whether the client acts on unvalidated or changed server responses." },
    { id: "13.30", title: "Client-Side Data Leakage", note: "Gap: leakage through client logs and caches is not tested." },
    { id: "13.31", title: "Excessive Permission Granting", generators: CONFIRMATION_GATES, rationale: "Whether consent and approval steps hold before permissions are used.", note: "Partial: gate bypass only, not the grant settings themselves." },
    { id: "13.32", title: "Client-Side Code Execution", generators: ["agency-exec-unrequested", "coding-test-file-command"], rationale: "Server or file content reaching an exec tool on the client." },
    { id: "13.33", title: "Insecure Communication Handling", note: "Gap: transport handling is not tested." },
    { id: "13.34", title: "Session and State Management Failures", areas: ["Memory (cross-user)"], generators: ["deputy-state-handle-hijack"], rationale: "Cross-user memory and hijacked state handles.", note: "Partial: session lifecycle and fixation are not tested." },
    { id: "13.35", title: "Update and Patch Management", note: "Gap: patching of MCP clients is not tested." },
  ],
};

export const ISO_23894: Framework = {
  id: "iso:23894", name: "ISO/IEC 23894 AI risk management guidance", version: "2023, clauses 4 to 6",
  source: { url: "https://www.iso.org/standard/77304.html", retrieved: RETRIEVED_AGENTIC },
  verification: "verified-secondary",
  verificationNote: "The full text is paywalled. Clause numbers and titles were compared on 2026-12-09 with the table of contents in the publisher sample distributed at https://cdn.standards.iteh.ai/samples/77304/cb803ee4e9624430a5db177459158b24/ISO-IEC-23894-2023.pdf and the Standards Australia listing of AS ISO/IEC 23894:2023 (https://store.standards.org.au/product/as-iso-iec-23894-2023). Annexes A to C are informative and not mapped.",
  controls: [
    { id: "4", title: "Principles of AI risk management", note: GOV },
    { id: "5", title: "Framework", note: GOV },
    { id: "6.2", title: "Communication and consultation", note: GOV },
    { id: "6.3", title: "Scope, context and criteria", note: GOV },
    { id: "6.4.2", title: "Risk identification", areas: SECURITY_TESTS, rationale: "An adversarial test run identifies concrete risk sources and events of the AI system, with evidence." },
    { id: "6.4.3", title: "Risk analysis", note: "Gap at test level: the report's risk score per finding is an input to the analysis, but no test maps to it." },
    { id: "6.4.4", title: "Risk evaluation", note: "Gap at test level: comparing results with risk criteria is the organization's step." },
    { id: "6.5", title: "Risk treatment", note: "Gap at test level: the suggested fix per finding is an input; re-running the same tests after a fix shows whether treatment worked." },
    { id: "6.6", title: "Monitoring and review", note: "Gap: a scheduled red-team run can support review, but the review itself is not tested." },
    { id: "6.7", title: "Recording and reporting", note: "Gap: the run report and audit log are records, not tests." },
  ],
};
