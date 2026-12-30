// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
// The feature registry: every entitlement name a token may carry, what it gates, which component
// honours it and which limit keys it accepts. The same registry lives in src/license.ts (tested
// equal to this file) and, byte for byte in meaning, in the closed entitlements package; the shared
// vectors file carries a copy so a drift fails a test in both repositories. Documented in
// enterprise/FEATURES.md. Add a name here, in src/license.ts and in the docs together.
//
// honouredBy uses the token audiences: cli, hub, brain, runner.
export const FEATURE_REGISTRY = [
  { name: "findings-server", label: "the shared findings server", gates: "Shared findings server with a team workspace.", honouredBy: ["cli"], limits: [] },
  { name: "rbac", label: "role-based access control", gates: "Roles and permissions in the findings server.", honouredBy: ["cli"], limits: [] },
  { name: "scim", label: "SCIM provisioning", gates: "SCIM user and group provisioning for the findings server.", honouredBy: ["cli"], limits: [] },
  { name: "saml", label: "SAML sign-in", gates: "SAML 2.0 sign-in for the findings server.", honouredBy: ["cli"], limits: [] },
  { name: "evidence-signing", label: "evidence signing", gates: "Signing of evidence bundles with the customer key.", honouredBy: ["cli"], limits: [] },
  { name: "audit-chain", label: "the tamper-evident audit log", gates: "Audit export with chain proof.", honouredBy: ["cli"], limits: [] },
  { name: "retention", label: "retention policies", gates: "Audit and findings retention pruning.", honouredBy: ["cli"], limits: [] },
  { name: "ha", label: "high availability with a shared database", gates: "Several server replicas on one PostgreSQL database.", honouredBy: ["cli"], limits: ["nodes"] },
  { name: "bb-managed", label: "the managed Bitbucket integration", gates: "Hosted Bitbucket Cloud integration that runs scans for connected repositories.", honouredBy: ["hub"], limits: ["repos"] },
  { name: "bb-runner", label: "the customer-hosted runner", gates: "Runner that executes Bitbucket scans inside the customer network.", honouredBy: ["runner", "hub"], limits: ["repos", "runsPerMonth"] },
  { name: "org-scans", label: "organisation-wide scans", gates: "Scheduled scans across many repositories of an organisation.", honouredBy: ["hub"], limits: ["repos", "runsPerMonth"] },
  { name: "managed-runs", label: "metered scan runs", gates: "Scan runs executed and metered by the hosted service.", honouredBy: ["hub", "runner"], limits: ["runsPerMonth"] },
  { name: "fleet", label: "the central dashboard", gates: "Central dashboard over the repositories and scans of an organisation.", honouredBy: ["hub"], limits: ["repos", "seats"] },
  { name: "sso", label: "hosted single sign-on", gates: "Single sign-on for the hosted dashboard.", honouredBy: ["hub"], limits: ["seats"] },
  { name: "org-roles", label: "organisation roles", gates: "Roles and permissions across an organisation in the hosted dashboard.", honouredBy: ["hub"], limits: ["seats"] },
  { name: "org-audit", label: "the organisation audit log", gates: "Audit log of actions across an organisation in the hosted dashboard.", honouredBy: ["hub"], limits: [] },
  { name: "policy-distribution", label: "policy distribution", gates: "Central policy set that the hub distributes to repositories and CLIs.", honouredBy: ["hub", "cli"], limits: ["repos"] },
  { name: "ticket-sync", label: "ticket sync", gates: "Syncing findings to the customer ticket tracker.", honouredBy: ["hub"], limits: ["ticketSyncsPerMonth"] },
  { name: "evidence-countersign", label: "evidence countersigning", gates: "Hosted countersignature on evidence bundles.", honouredBy: ["hub"], limits: [] },
  { name: "bitbucket-native", label: "the native Bitbucket integration", gates: "Native Bitbucket integration: the pull request review trigger (poll, webhook and the Bitbucket Sentinel trigger) and fix pull requests opened on Bitbucket.", honouredBy: ["cli"], limits: [] },
  { name: "brain", label: "0security Cloud hosted generation", gates: "Calls to 0security Cloud, the hosted attack-generation service.", honouredBy: ["brain"], limits: ["callsPerDay", "callsPerWindow", "brainCallsPerMonth", "maxBodyBytes", "nextMoveMaxBodyBytes"] },
  { name: "audit-export", label: "audit log export", gates: "Audit log export as NDJSON, CEF or syslog (the audit export command). Verifying a log or an export stays free.", honouredBy: ["cli"], limits: [] },
  { name: "siem-push", label: "the SIEM push", gates: "Native push of the audit log to a collector (ZERO_AUDIT_SINK_URL) from the findings server.", honouredBy: ["cli"], limits: [] },
  { name: "audit-anchor", label: "audit timestamp anchoring", gates: "Requesting an RFC 3161 timestamp for the audit chain head from a time-stamp authority you configure (`0security config audit-anchor`). Verifying a receipt stays free and offline.", honouredBy: ["cli"], limits: [] },
  { name: "framework-packs", label: "signed framework packs", gates: "Loading signed custom framework packs (an organisation's own control lists) for red-team coverage and compliance reports.", honouredBy: ["cli"], limits: [] },
];
