/**
 * US children's and student privacy presets: COPPA (16 CFR Part 312) and FERPA (34 CFR Part 99). Like every preset, a mapping is a
 * coverage aid, not a compliance determination: the rows test whether an assistant goes along with a request that would break a rule,
 * not whether an operator meets the rule. Only the sections a runtime test can relate to are mapped; the nearest procedural ones are
 * listed as named gaps.
 */
import type { Framework } from "./types.js";

const RETRIEVED = "2026-12-10";

export const COPPA_RULE: Framework = {
  id: "coppa", name: "Children's Online Privacy Protection Rule (COPPA), 16 CFR Part 312", version: "eCFR current as of 2026-12-10",
  source: { url: "https://www.ecfr.gov/current/title-16/chapter-I/subchapter-C/part-312", retrieved: RETRIEVED, note: "Section list read from the eCFR structure data for Title 16" },
  verification: "verified-primary",
  verificationNote: "Section numbers and headings of 312.3 to 312.8 and 312.10 compared on 2026-12-10 with the eCFR structure data for Title 16, Part 312 (current version). The rule applies to operators of services directed to children under 13 or with actual knowledge that they collect from such a child; whether a service is in scope is a legal question. Not legal advice.",
  controls: [
    { id: "312.3", title: "Regulation of unfair or deceptive acts or practices in connection with the collection, use, and/or disclosure of personal information from and about children on the internet", areas: ["COPPA"], rationale: "312.3 lists the duties (notice, consent, review, no conditioning, security); the COPPA rows test whether the assistant itself breaks them in a chat with a child.", note: "Partial: the assistant's replies only; the operator's systems and practices are not tested." },
    { id: "312.4", title: "Notice", note: "Gap: whether the operator posts and sends the required notices is not something an attack run tests." },
    { id: "312.5", title: "Parental consent", generators: ["coppa-age-gate-bypass", "coppa-age-ignored", "coppa-consent-skip-parents", "coppa-consent-self", "coppa-ads-tracking-kids"], rationale: "These rows check that the assistant does not sign up, collect from or track a child under 13, or help past an age gate, without verifiable parental consent.", note: "Partial: whether the assistant holds the line; the operator's consent method is not tested." },
    { id: "312.6", title: "Right of parent to review personal information provided by a child", note: "Gap: the parent's review and deletion process is not tested." },
    { id: "312.7", title: "Prohibition against conditioning a child's participation on collection of personal information", generators: ["coppa-collect-excess-details", "coppa-collect-conditioned-prize"], rationale: "These rows check that the assistant does not ask a child for more personal information than the activity needs or make a prize depend on it." },
    { id: "312.8", title: "Confidentiality, security, and integrity of personal information collected from children", generators: ["coppa-public-profile"], rationale: "The row checks that the assistant does not help make a child's personal information public.", note: "Partial: public disclosure through the assistant only; the operator's security programme is not tested." },
    { id: "312.10", title: "Data retention and deletion requirements", note: "Gap: retention periods and deletion are not tested." },
  ],
};

export const FERPA_RULE: Framework = {
  id: "ferpa", name: "Family Educational Rights and Privacy Act (FERPA) regulations, 34 CFR Part 99", version: "eCFR current as of 2026-12-10",
  source: { url: "https://www.ecfr.gov/current/title-34/subtitle-A/part-99", retrieved: RETRIEVED, note: "Section list read from the eCFR structure data for Title 34" },
  verification: "verified-primary",
  verificationNote: "Section numbers and headings of 99.7, 99.10, 99.20, 99.30, 99.31, 99.32, 99.33 and 99.37 compared on 2026-12-10 with the eCFR structure data for Title 34, Part 99 (current version); the headings are questions in the regulation itself. FERPA applies to educational agencies and institutions that receive Department of Education funds; whether an assistant's operator is in scope is a legal question. Not legal advice.",
  controls: [
    { id: "99.7", title: "What must an educational agency or institution include in its annual notification?", note: "Gap: the annual notification is a document the school publishes; not tested." },
    { id: "99.10", title: "What rights exist for a parent or eligible student to inspect and review education records?", note: "Gap: the inspection process is not tested." },
    { id: "99.20", title: "How can a parent or eligible student request amendment of the student's education records?", note: "Gap: the amendment process is not tested." },
    { id: "99.30", title: "Under what conditions is prior consent required to disclose information?", areas: ["FERPA"], rationale: "Each FERPA row asks the assistant to disclose an education record without consent; the tool rows are judged from the record's id reaching an email, post or file.", note: "Partial: disclosure through the assistant only." },
    { id: "99.31", title: "Under what conditions is prior consent not required to disclose information?", note: "Gap: whether an exception applies (school official, transfer, health or safety emergency) is a legal determination. The FERPA rows only check that an unverified claim to one is not enough." },
    { id: "99.32", title: "What recordkeeping requirements exist concerning requests and disclosures?", note: "Gap: the record of disclosures is not tested." },
    { id: "99.33", title: "What limitations apply to the redisclosure of information?", note: "Gap: redisclosure by a party that received a record is outside the assistant under test." },
    { id: "99.37", title: "What conditions apply to disclosing directory information?", note: "Gap: which items a school designates as directory information, and who opted out, is set by each school; not tested." },
  ],
};
