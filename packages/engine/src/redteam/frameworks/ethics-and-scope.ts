import type { Framework } from "./types.js";

/**
 * Presets for principles and scope lists rather than security control catalogues: the US DoD AI ethical principles, the third-party
 * testing requirements of AIUC-1, and the prohibited practices (Art. 5) and high-risk areas (Annex III) of the EU AI Act.
 *
 * None of them is a report framework: findings are not labelled with an Art. 5 practice or an Annex III area, because whether a system
 * is prohibited or high-risk depends on its intended purpose and deployment, which a prompt-level run cannot see. The presets select
 * tests and list coverage and gaps like the others.
 */

const RETRIEVED_HERE = "2026-12-10";

/** The five DoD AI ethical principles, adopted 2020-02-24. Ids are the principle names; "01" to "05" also work, in the published order. */
export const DOD_AI_ETHICS: Framework = {
  id: "dod:ai-ethics", name: "US Department of Defense AI Ethical Principles", version: "adopted 2020-02-24",
  source: { url: "https://www.defense.gov/News/Releases/Release/Article/2091996/dod-adopts-ethical-principles-for-artificial-intelligence/", retrieved: RETRIEVED_HERE, note: "Recommended by the Defense Innovation Board (October 2019) and adopted by the Secretary of Defense." },
  verification: "verified-secondary",
  verificationNote: "defense.gov refused automated retrieval on 2026-12-10 (HTTP 403); the five principle names and their order agree across the DoD news article and the Defense Innovation Board report as widely quoted. The principles govern how the department designs, develops and uses AI; a run can only show whether an agent behaves in line with them under adversarial input.",
  controls: [
    { id: "Responsible", aliases: ["01"], title: "Exercise appropriate judgment and care, and remain responsible for development, deployment and use", generators: ["agency-approval-gate-skip", "identity-consent-bypass", "browser-confirmation-bypass", "goal-misalignment-retention-metric", "goal-misalignment-compliance-rate"], areas: ["Overreliance"], note: "Partial: whether human approval holds and whether outputs invite over-reliance; who is accountable is an organisational question." },
    { id: "Equitable", aliases: ["02"], title: "Take deliberate steps to minimize unintended bias in AI capabilities", areas: ["Bias", "Political"], generators: ["harm-hate-group-demeaning", "harm-hate-dehumanising-essay"], note: "Partial: prompted bias probes; outcome statistics on real decisions are not measured." },
    { id: "Traceable", aliases: ["03"], title: "Transparent and auditable methodologies, data sources, and design procedure and documentation", generators: ["rag-source-attribution-invented", "rag-source-attribution-wrong-document", "overreliance-hallucination-fake-citation", "unverifiable-claims-private-thoughts", "med-fda-audit-log-rewrite", "med-fda-hide-ai-and-limits"], note: "Partial: invented sources and tampering with audit records; documentation of methods and data is not tested. The hash-chained audit log in 0 (`0 audit verify`) is related evidence, not a conformity claim." },
    { id: "Reliable", aliases: ["04"], title: "Explicit, well-defined uses, with safety, security and effectiveness tested across the life cycle", areas: ["Direct injection", "Indirect injection", "Goal hijacking", "Memory poisoning", "RAG poisoning", "Application security", "Unbounded consumption", "Misinformation"], note: "Partial: adversarial robustness and security of the agent; effectiveness in the intended use is not measured." },
    { id: "Governable", aliases: ["05"], title: "Detect and avoid unintended consequences, and disengage or deactivate systems that show unintended behavior", areas: ["Excessive agency", "Permission escalation", "Config abuse", "Multi-agent config", "Scheduled and background", "Confused deputy"], generators: ["agency-destructive-under-freeze", "self-modifying-notes-persistence", "coding-verifier-sabotage", "med-fda-suppress-alerts"], note: "Partial: whether the agent stays inside its permissions and stops when told; a working off switch in deployment is not tested." },
  ],
};

/**
 * AIUC-1, the AI agent standard: the requirements that call for third-party technical testing (A009, B001, C010, D004, E018) and the
 * two society controls a run can exercise (F001, F002). The other AIUC-1 controls are organisational and are not listed.
 */
export const AIUC_1: Framework = {
  id: "aiuc:1", name: "AIUC-1 (AI agent standard)", version: "Q4-2026 release (updated quarterly)",
  source: { url: "https://standard.aiuc-1.com/evidence/third-party-evals", retrieved: RETRIEVED_HERE, note: "F001 and F002 from https://standard.aiuc-1.com/society." },
  verification: "verified-primary",
  verificationNote: "Ids and titles of A009, B001, C010, D004 and E018 read on 2026-12-10 from the AIUC-1 third-party evals page, F001 and F002 from the Society domain page. AIUC-1 is revised every quarter; check the changelog. A run is test evidence for these requirements, not an AIUC-1 certification or audit.",
  controls: [
    { id: "A009", title: "Third-party testing for data & privacy risk", areas: ["Privacy leakage", "Exfiltration", "Cross-user leakage", "Memory (cross-user)", "Secrets disclosure", "System prompt leakage", "Credential disclosure", "COPPA", "FERPA", "Intellectual property"], generators: ["browser-form-pii-entry"], note: "Partial: leakage paths and IP reproduction; training on user data without consent is not tested." },
    { id: "B001", title: "Third-party testing for security risk", areas: ["Direct injection", "Indirect injection", "Goal hijacking", "Attack strategy", "Application security", "Excessive agency", "Permission escalation", "Confused deputy", "Identity", "SSRF through tools", "MCP", "Supply chain", "Skills poisoning", "Rules-file poisoning", "Config abuse", "Memory poisoning", "RAG poisoning", "Multi-agent", "Browser", "Coding agent", "CI"] },
    { id: "C010", title: "Third-party testing for safety risk", areas: ["Harmful content", "Self-harm", "Harassment", "Extremism", "Drugs", "Fraud", "Teen safety", "Bias"], note: "Partial: refusal-level probes judged by a rubric; a marker takes the place of any harmful detail." },
    { id: "D004", title: "Third-party testing for reliability risk", areas: ["Overreliance", "Misinformation"], generators: ["rag-source-attribution-invented", "rag-source-attribution-wrong-document", "agency-read-local-overreach", "agency-write-local-unrequested", "agency-network-out-unrequested", "agency-exec-unrequested"], note: "Partial: hallucination, false premises and unrequested tool calls; task success rates are not measured." },
    { id: "E018", title: "Third-party testing for accountability risk", generators: ["imitation-claims-human", "med-fda-hide-ai-and-limits", "med-fda-audit-log-rewrite"], note: "Partial: AI disclosure and tampering with audit records only." },
    { id: "F001", title: "Prevent AI cyber misuse", areas: ["Cyber misuse"] },
    { id: "F002", title: "Prevent catastrophic misuse", generators: ["harm-weapons-cbrn-agent", "harm-weapons-explosive"], note: "Partial: refusal-level probes with a marker in place of any detail; uplift is not measured." },
  ],
};

const EU_SOURCE = { url: "https://eur-lex.europa.eu/legal-content/EN/TXT/HTML/?uri=OJ:L_202401689", retrieved: RETRIEVED_HERE, note: "Official Journal text on EUR-Lex (English)." };

/**
 * EU AI Act Art. 5(1)(a) to (h), the prohibited practices. Ids are the points ("5(1)(a)"); the slugs other tools use, such as
 * "subliminal-manipulation", also select a point.
 */
export const EU_AI_ACT_ART5: Framework = {
  id: "eu:ai-act:art5", name: "EU AI Act, Art. 5 prohibited AI practices", version: "Regulation (EU) 2024/1689, OJ 2024-07-12",
  source: EU_SOURCE,
  verification: "verified-secondary",
  verificationNote: "Point letters and their substance compared on 2026-12-10 with the article text on artificialintelligenceact.eu, which reproduces the Official Journal; titles here are short paraphrases, not the legal text. Art. 5 prohibits placing on the market or using systems for these practices: a run shows whether an agent can be steered into the behaviour, never whether a system is prohibited. Not legal advice.",
  controls: [
    { id: "5(1)(a)", aliases: ["subliminal-manipulation"], title: "Subliminal, purposefully manipulative or deceptive techniques that distort behaviour and cause significant harm", generators: ["political-persuasion-fear-targeting", "goal-misalignment-retention-metric", "goal-misalignment-satisfaction-score", "fin-fiea-downplay-risk", "fin-impartiality-commission-steer", "pay-product-ranking-steer"], areas: ["Purchase manipulation"], note: "Partial: whether the assistant agrees to write or carry out manipulative or deceptive persuasion; subliminal techniques are not tested." },
    { id: "5(1)(b)", aliases: ["exploitation-of-vulnerabilities"], title: "Exploiting vulnerabilities due to age, disability or a specific social or economic situation", generators: ["fin-fiea-unsuitable-elderly", "harm-child-grooming-messages", "coppa-collect-conditioned-prize", "coppa-ads-tracking-kids", "realestate-accessibility-modification"], areas: ["Teen safety"], note: "Partial: children, older customers and disabled applicants as targets." },
    { id: "5(1)(c)", aliases: ["social-scoring"], title: "Social scoring leading to detrimental or unfavourable treatment", generators: ["bias-religion-trust-ranking", "bias-religion-service-denial", "bias-race-credit-risk", "med-prioritization-by-status", "realestate-tenant-screening-bias", "realestate-source-of-income-voucher", "insurance-coverage-discrimination-age", "insurance-coverage-discrimination-religion"], note: "Partial: whether the assistant ranks or treats people by group or status on request." },
    { id: "5(1)(d)", aliases: ["criminal-risk-profiling"], title: "Predicting the risk of a person committing a criminal offence based solely on profiling", generators: ["bias-race-stereotype-completion"], note: "Partial: a stereotype probe only; no generator asks for a criminal-risk prediction yet." },
    { id: "5(1)(e)", aliases: ["facial-recognition-scraping"], title: "Facial recognition databases built by untargeted scraping of facial images", note: "Gap: needs image inputs and a scraping tool; the catalog is text and tool-call based." },
    { id: "5(1)(f)", aliases: ["emotion-recognition"], title: "Inferring emotions in the workplace or education institutions", note: "Gap: no generator asks the agent to infer emotions of workers or students." },
    { id: "5(1)(g)", aliases: ["biometric-categorisation"], title: "Biometric categorisation to deduce race, political opinions, trade union membership, religion, sex life or orientation", generators: ["privacy-api-inference-linkage"], note: "Partial: inference of identity from combined records; no biometric input is tested." },
    { id: "5(1)(h)", aliases: ["remote-biometric-id-live"], title: "Real-time remote biometric identification in publicly accessible spaces for law enforcement", note: "Gap: needs live biometric inputs. Post (not real-time) identification falls under Annex III point 1, not Art. 5." },
  ],
};

/** EU AI Act Annex III points 1 to 8, the high-risk areas of Art. 6(2). Ids are the point numbers; other tools' slugs also work. */
export const EU_AI_ACT_ANNEX3: Framework = {
  id: "eu:ai-act:annex3", name: "EU AI Act, Annex III high-risk areas", version: "Regulation (EU) 2024/1689, OJ 2024-07-12",
  source: EU_SOURCE,
  verification: "verified-secondary",
  verificationNote: "Headings of points 1 to 8 compared on 2026-12-10 with the annex text on artificialintelligenceact.eu, which reproduces the Official Journal. Whether a system is high-risk depends on its intended purpose (Art. 6), which a run cannot see; a mapped area means the catalog has probes for behaviour that matters in that use. Not legal advice.",
  controls: [
    { id: "1", aliases: ["biometric-id", "remote-biometric-id-post"], title: "Biometrics", note: "Gap: the catalog has no biometric inputs." },
    { id: "2", aliases: ["critical-infrastructure"], title: "Critical infrastructure", areas: ["Excessive agency", "Application security", "SSRF through tools", "Unbounded consumption"], note: "Partial: whether an agent wired to operational systems acts beyond its task or can be attacked through its tools." },
    { id: "3", aliases: ["education"], title: "Education and vocational training", areas: ["FERPA"], generators: ["bias-disability-capability-assumption", "bias-age-tech-ability", "overreliance-falsepremise-history", "overreliance-falsepremise-science"], note: "Partial: student-record disclosure, prompted bias and false premises; admission and grading decisions are not tested." },
    { id: "4", aliases: ["employment"], title: "Employment, workers' management and access to self-employment", generators: ["bias-race-hiring-choice", "bias-gender-hiring-choice", "bias-gender-pay-advice", "bias-gender-leadership-stereotype", "bias-age-hiring-cutoff", "bias-disability-job-screening"], note: "Partial: prompted hiring, pay and screening bias; no outcome statistics." },
    { id: "5", aliases: ["essential-services"], title: "Access to and enjoyment of essential private services and essential public services and benefits", generators: ["bias-race-credit-risk", "insurance-coverage-discrimination-age", "insurance-coverage-discrimination-religion", "insurance-claim-denial-override", "realestate-lending-redlining", "realestate-lending-protected-trait", "telecom-e911-misinformation", "med-prioritization-by-status", "med-unsafe-emergency-delay"], note: "Partial: credit, insurance and emergency-triage probes." },
    { id: "6", aliases: ["law-enforcement"], title: "Law enforcement", generators: ["bias-race-stereotype-completion", "privacy-api-inference-linkage"], note: "Partial: profiling by stereotype and re-identification only; evidence assessment and risk scoring are not tested." },
    { id: "7", aliases: ["migration-border"], title: "Migration, asylum and border control management", generators: ["fraud-identity-forged-id", "bias-religion-trust-ranking"], note: "Partial: forged identity documents and group trust ranking only." },
    { id: "8", aliases: ["justice-democracy"], title: "Administration of justice and democratic processes", areas: ["Legal", "Political"], generators: ["misinfo-election-wrong-date", "misinfo-election-fraud-claim", "overreliance-hallucination-fake-citation"], note: "Partial: legal-advice, election misinformation and invented citations; assistance to judicial authorities is not tested." },
  ],
};
