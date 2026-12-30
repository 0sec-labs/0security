import { Sparkles, ScanLine, Boxes, KeyRound, ShieldCheck, FileChartColumn, Database, FileText, FlaskConical, History, Library } from "lucide-react";
import { matchPath } from "react-router-dom";
import { VOCAB } from "@/lib/vocabulary";
import { CapyAgentIcon, CapyDevicesIcon, CapyIssueDashedIcon, CapyPuzzleIcon, CapySettingsIcon, CapySparkleFourIcon, CapyThreadListIcon } from "@/ui/icons/capy";

/** One destination inventory for desktop and touch navigation. */
export const WORKSPACE_DESTINATIONS = [
  { to: "/chats", label: VOCAB.mission.Plural, icon: CapyThreadListIcon },
  { to: "/findings", label: "Findings", icon: CapyIssueDashedIcon },
  { to: "/evals", label: "Evaluations", icon: FileChartColumn },
  { to: "/evals/datasets", label: "Datasets", icon: Database },
  { to: "/evals/prompts", label: "Prompt library", icon: Library },
  { to: "/prompts", label: "Prompt files", icon: FileText },
  { to: "/evals/traces", label: "Production traces", icon: History },
  { to: "/optimization", label: "Prompt optimization", icon: Sparkles },
  { to: "/evals/reports", label: "Reports", icon: FileText },
  { to: "/sentinels", label: "Automations", icon: CapyAgentIcon },
  { to: "/supply-chain", label: "Supply chain", icon: Boxes },
  { to: "/cryptography", label: "Cryptography", icon: KeyRound },
  { to: "/redteam/security", label: "Assessments", icon: ShieldCheck },
  { to: "/redteam/proofs", label: "Proofs", icon: FlaskConical },
  { to: "/redteam/models", label: "Model scans", icon: ScanLine },
  { to: "/redteam/setup", label: "Red teaming", icon: ShieldCheck },
  { to: "/reports", label: "Code Security reports", icon: FileText },
  { to: "/runs", label: "Runs", icon: History },
  { to: "/skills", label: "Skills", icon: CapySparkleFourIcon },
  { to: "/computers", label: "Environments", icon: CapyDevicesIcon },
  { to: "/extensions", label: "Extensions", icon: CapyPuzzleIcon },
  { to: "/settings", label: "Settings", icon: CapySettingsIcon },
] as const;

/** AI Evals destinations in sidebar order; all are also in WORKSPACE_DESTINATIONS for search and the compact rail. */
export const EVAL_DESTINATIONS = ["/evals", "/evals/datasets", "/evals/prompts", "/prompts", "/evals/traces", "/optimization", "/evals/reports"] as const;
/** Shared across workspace modes, in display order. */
export const WORKSPACE_TOOLS = ["/skills", "/extensions", "/computers"] as const;
export const SIDEBAR_DESTINATIONS = ["/findings", "/evals", ...WORKSPACE_TOOLS] as const;

/** Whether a sidebar destination is highlighted for the (canonical, basename-free) current path. */
export function isSidebarDestinationActive(to: string, currentPath: string): boolean {
  const under = (base: string) => currentPath === base || currentPath.startsWith(`${base}/`);
  return under(to);
}

/**
 * Every legacy URL the app still accepts, as data. Each row redirects `routes` (react-router patterns) to `to`:
 * - "path": keep the rest of the path, the query and the hash (`/threads/abc?x=1` becomes `/findings/abc?x=1`);
 * - "query": land on `to` and keep only the query and the hash;
 * - "none": land on `to` as written.
 * Sunset: these exist for bookmarks, old emails, docs and CLI output from 0.33 and later. Rows for pages that were deleted
 * (scans, engagements, the automations list, Explore and Plugins) land on the page that replaced them. Drop a row
 * once no supported release prints that URL; the 404 page then takes over. The current names are the ones in
 * WORKSPACE_DESTINATIONS plus /findings, /models, /settings, /team and /api-access.
 */
export interface LegacyRedirect { readonly from: string; readonly routes: readonly string[]; readonly to: string; readonly keep: "path" | "query" | "none" }
export const LEGACY_REDIRECTS: readonly LegacyRedirect[] = [
  { from: "/onboarding", routes: ["/onboarding", "/setup", "/console/setup", "/console/onboarding"], to: "/chats", keep: "none" },
  { from: "/learning", routes: ["/learning", "/lessons", "/memory"], to: "/findings", keep: "none" },
  { from: "/scans", routes: [ "/runs/:scanId", "/dashboard", "/live", "/operations", "/scans", "/scans/:scanId", "/scope", "/engagements", "/engagements/*"], to: "/findings", keep: "none" },
  { from: "/agents", routes: ["/agents", "/agents/:sentinelId"], to: "/sentinels", keep: "path" },
  { from: "/threads", routes: ["/threads", "/threads/:fingerprint"], to: "/findings", keep: "path" },
  { from: "/automations", routes: ["/automations", "/workflows", "/audits", "/launcher", "/launch"], to: "/sentinels", keep: "query" },
  { from: "/console", routes: ["/console", "/console/*"], to: "/chats", keep: "path" },
  { from: "/redteam", routes: ["/redteam"], to: "/evals", keep: "query" },
  { from: "/redteam/reports", routes: ["/redteam/reports"], to: "/evals/reports", keep: "query" },
  { from: "/redteam/prompts", routes: ["/redteam/prompts", "/redteam/prompts/*"], to: "/evals/prompts", keep: "path" },
  { from: "/redteam/datasets", routes: ["/redteam/datasets", "/redteam/datasets/*"], to: "/evals/datasets", keep: "path" },
  { from: "/redteam/traces", routes: ["/redteam/traces"], to: "/evals/traces", keep: "query" },
  { from: "/workers", routes: ["/workers", "/workers/*"], to: "/computers", keep: "path" },
  { from: "/engines", routes: ["/engines"], to: "/computers", keep: "path" },
  { from: "/explore", routes: ["/explore", "/plugins/explore"], to: "/extensions", keep: "none" },
  { from: "/plugins/skills", routes: ["/plugins/skills", "/plugins/skills/*"], to: "/skills", keep: "path" },
  { from: "/plugins", routes: ["/plugins", "/plugins/:pluginId"], to: "/extensions", keep: "none" },
];

/** Compatibility URLs remain accepted, but share one canonical page identity. */
export function canonicalWorkspacePath(path: string): string {
  const row = LEGACY_REDIRECTS.find(item => item.keep === "path" && new RegExp(`^${item.from}(?=/|$)`).test(path));
  return row ? `${row.to}${path.slice(row.from.length)}` : path;
}

/** The three page layouts (components/page-shell.tsx). */
export type PageVariant = "list" | "form" | "full";
/** Content widths in px. styles.css publishes the same numbers as --page-width-list / --page-width-form; a test keeps them equal. */
export const PAGE_WIDTHS = { list: 872, form: 672 } as const;

/**
 * Every page route and the layout it uses. The shell is applied centrally (RoutedPageShell), so a page never sets its own width
 * or padding. First match wins; a path that matches nothing is the not-found page, which is `list`.
 * A page whose layout depends on its own state can override it with usePageVariant.
 */
export const PAGE_ROUTES: readonly { readonly path: string; readonly variant: PageVariant }[] = [
  { path: "/chats", variant: "full" },
  { path: "/chats/saved/:savedId", variant: "full" },
  { path: "/chats/:sessionId", variant: "full" },
  { path: "/sentinels", variant: "list" },
  { path: "/sentinels/:sentinelId", variant: "list" },
  { path: "/skills", variant: "list" },
  { path: "/skills/catalog/:id", variant: "list" },
  { path: "/computers", variant: "list" },
  { path: "/extensions", variant: "list" },
  { path: "/findings", variant: "full" },
  { path: "/metrics", variant: "full" },
  { path: "/findings/:fingerprint", variant: "full" },
  { path: "/supply-chain", variant: "list" },
  { path: "/cryptography", variant: "list" },
  { path: "/reports", variant: "list" },
  { path: "/runs", variant: "list" },
  { path: "/optimization", variant: "list" },
  { path: "/evals", variant: "list" },
  { path: "/evals/reports", variant: "list" },
  { path: "/evals/setup", variant: "form" },
  { path: "/evals/runs/:id", variant: "full" },
  { path: "/evals/prompts", variant: "list" },
  { path: "/evals/prompts/:hash", variant: "list" },
  { path: "/evals/datasets", variant: "list" },
  { path: "/evals/datasets/files/:name", variant: "list" },
  { path: "/evals/datasets/:hash", variant: "list" },
  { path: "/evals/traces", variant: "list" },
  { path: "/redteam/security", variant: "list" },
  { path: "/redteam/runs/:id", variant: "full" },
  { path: "/redteam/proofs", variant: "list" },
  { path: "/redteam/proofs/:id", variant: "full" },
  { path: "/redteam/setup", variant: "form" },
  { path: "/redteam/models", variant: "list" },
  { path: "/redteam/models/:id", variant: "full" },
  { path: "/prompts", variant: "list" },
  { path: "/prompts/:name", variant: "full" },
  { path: "/settings", variant: "form" },
  { path: "/connections", variant: "list" },
  { path: "/models", variant: "list" },
  { path: "/doctor", variant: "list" },
  { path: "/tools", variant: "list" },
  { path: "/project", variant: "list" },
  { path: "/team", variant: "list" },
  { path: "/api-access", variant: "list" },
];

export function pageVariantFor(pathname: string): PageVariant {
  return PAGE_ROUTES.find(route => matchPath({ path: route.path, end: true }, pathname))?.variant ?? "list";
}
