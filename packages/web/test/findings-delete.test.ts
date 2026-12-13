import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

// The shared dialog renders into a portal, which server rendering leaves empty: record its props and render them inline.
const dialogProps: Array<Record<string, unknown>> = [];
vi.mock("../src/ui/components/confirm-dialog", async () => {
  const { createElement: h } = await import("react");
  return {
    ConfirmDialog: (props: Record<string, unknown>) => {
      dialogProps.push(props);
      return h("div", { role: "dialog" }, h("h2", null, props.title as string), h("p", null, props.description as string), props.error as never, h("button", null, "Cancel"), h("button", { "data-destructive": String(props.destructive) }, props.confirmLabel as string));
    },
  };
});
import { FindingsOrg } from "../src/components/findings/findings-org";
import { DeleteFindingsConfirm } from "../src/components/findings/findings-delete-dialog";
import {
  canDeleteOrgFindings, deleteConfirmCopy, deletePath, retentionLabel, type OrgFinding, type OrgOverview,
} from "../src/components/findings/findings-org-model";
import { TeamAccessContext } from "../src/components/team-access";
import { queryKeys } from "../src/queries";

const finding: OrgFinding = {
  fingerprint: "fx:abc", id: "row-1", title: "SQL injection in login", severity: "high", category: "sqli",
  triageStatus: "new", triageNote: null, triageExpiresAt: null, triageApprover: null,
  repo: "acme/api", source: "ci-main", tool: null, firstSeen: Date.now(), lastSeen: Date.now(),
};
const overview = (retentionDays: number | null): OrgOverview => ({
  available: true, canWrite: true, retentionDays, repos: ["acme/api"], findings: [finding], truncated: false, uploads: [],
  summary: { total: 1, open: 1, bySeverity: { high: 1 }, byStatus: { new: 1 }, byRepo: [{ repo: "acme/api", total: 1, open: 1, bySeverity: { high: 1 } }], suppressions: [] },
});

type Team = Parameters<typeof canDeleteOrgFindings>[0];
const owner: Team = { enabled: true, user: { role: "owner", permissions: ["findings.read", "settings.write"] } };
const editor: Team = { enabled: true, user: { role: "editor", permissions: ["findings.read", "findings.triage"] } };

function renderOrg(team: Team, repo: string | null, retentionDays: number | null = null): string {
  const client = new QueryClient();
  client.setQueryData<OrgOverview>(queryKeys.findingsOrg(repo), overview(retentionDays));
  const status = { enabled: team.enabled, sso: false, ...(team.user ? { user: { workspaceId: "w", userId: "u", displayName: "U", ...team.user } } : {}) } as never;
  return renderToStaticMarkup(createElement(TeamAccessContext, { value: status },
    createElement(QueryClientProvider, { client },
      createElement(MemoryRouter, { initialEntries: [repo ? `/findings?view=org&repo=${encodeURIComponent(repo)}` : "/findings?view=org"] }, createElement(FindingsOrg)))));
}

describe("owner gate", () => {
  it("lets the owner (settings.write) and the single-user console delete, and no one else", () => {
    expect(canDeleteOrgFindings({ enabled: false })).toBe(true);
    expect(canDeleteOrgFindings(owner)).toBe(true);
    expect(canDeleteOrgFindings({ enabled: true, user: { role: "viewer", permissions: ["settings.write"] } })).toBe(true);
    expect(canDeleteOrgFindings(editor)).toBe(false);
    expect(canDeleteOrgFindings({ enabled: true, user: { role: "triager", permissions: ["findings.read", "findings.triage", "users.manage"] } })).toBe(false);
    expect(canDeleteOrgFindings({ enabled: true, user: { role: "owner" } })).toBe(true);
    expect(canDeleteOrgFindings({ enabled: true, user: { role: "editor" } })).toBe(false);
    expect(canDeleteOrgFindings({ enabled: true, user: null })).toBe(false);
  });

  it("shows Delete on each finding and the repository delete to the owner", () => {
    const markup = renderOrg(owner, "acme/api");
    expect(markup).toContain('aria-label="Delete SQL injection in login"');
    expect(markup).toContain("Delete all findings for this repository");
  });

  it("offers the repository delete only with a repository selected", () => {
    const markup = renderOrg(owner, null);
    expect(markup).toContain('aria-label="Delete SQL injection in login"');
    expect(markup).not.toContain("Delete all findings for this repository");
  });

  it("hides every delete action from an account without settings.write", () => {
    const markup = renderOrg(editor, "acme/api");
    expect(markup).toContain("SQL injection in login");
    expect(markup).not.toContain("Delete SQL injection in login");
    expect(markup).not.toContain("Delete all findings");
  });
});

describe("retention", () => {
  it("shows the server's retention period, or that findings are kept", () => {
    expect(renderOrg(editor, null, 90)).toContain("Findings not reported for 90 days are removed automatically.");
    expect(renderOrg(editor, null, null)).toContain("Findings are kept until deleted.");
    expect(retentionLabel(1)).toBe("Findings not reported for 1 day are removed automatically.");
    expect(retentionLabel(undefined)).toBe("Findings are kept until deleted.");
  });
});

describe("confirm dialog", () => {
  it("names the finding, its repository and what is kept", () => {
    const copy = deleteConfirmCopy({ kind: "finding", id: "row-1", fingerprint: "fx:abc", title: "SQL injection in login", repo: "acme/api" });
    expect(copy.title).toBe("Delete “SQL injection in login”?");
    expect(copy.body).toContain("acme/api");
    expect(copy.body).toContain("triage history");
    expect(copy.body).toContain("cannot be undone");
    expect(copy.confirm).toBe("Delete finding");
  });

  it("names the repository and how many findings go", () => {
    const copy = deleteConfirmCopy({ kind: "repo", repo: "acme/api", findings: 12 });
    expect(copy.title).toBe("Delete all findings for acme/api?");
    expect(copy.body).toContain("12 findings and every upload record from acme/api");
    expect(copy.confirm).toBe("Delete 12 findings");
    expect(deleteConfirmCopy({ kind: "repo", repo: "acme/api", findings: 1 }).confirm).toBe("Delete 1 finding");
  });

  it("calls the existing delete routes", () => {
    expect(deletePath({ kind: "finding", id: "a b/c", fingerprint: "fx", title: "t", repo: "acme/api" })).toBe("/api/findings/a%20b%2Fc");
    expect(deletePath({ kind: "repo", repo: "acme/api", findings: 3 })).toBe("/api/findings?repo=acme%2Fapi");
  });

  it("renders a destructive confirm that names what goes", () => {
    dialogProps.length = 0;
    const markup = renderToStaticMarkup(createElement(DeleteFindingsConfirm, { target: { kind: "repo", repo: "acme/api", findings: 2 }, onCancel: () => {}, onConfirm: () => {} }));
    expect(markup).toContain("Delete all findings for acme/api?");
    expect(markup).toContain("2 findings and every upload record from acme/api");
    expect(markup).toContain('data-destructive="true"');
    expect(markup).toContain(">Delete 2 findings<");
    expect(markup).toContain("Cancel");
    expect(dialogProps[0]).toMatchObject({ open: true, destructive: true, pending: false });
  });

  it("locks the dialog and shows the server's refusal while and after deleting", () => {
    dialogProps.length = 0;
    const target = { kind: "finding" as const, id: "row-1", fingerprint: "fx:abc", title: "SQL injection in login", repo: "acme/api" };
    renderToStaticMarkup(createElement(DeleteFindingsConfirm, { target, pending: true, onCancel: () => {}, onConfirm: () => {} }));
    expect(dialogProps[0]).toMatchObject({ pending: true, confirmLabel: "Deleting…" });
    const markup = renderToStaticMarkup(createElement(DeleteFindingsConfirm, { target, error: "Only workspace owners can delete findings from the findings server.", onCancel: () => {}, onConfirm: () => {} }));
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("Only workspace owners can delete findings");
  });

  it("cancelling closes it; confirming runs the delete", () => {
    dialogProps.length = 0;
    const calls: string[] = [];
    renderToStaticMarkup(createElement(DeleteFindingsConfirm, { target: { kind: "repo", repo: "acme/api", findings: 2 }, onCancel: () => calls.push("cancel"), onConfirm: () => calls.push("confirm") }));
    const props = dialogProps[0] as { onOpenChange: (open: boolean) => void; onConfirm: () => void };
    props.onOpenChange(true); props.onOpenChange(false); props.onConfirm();
    expect(calls).toEqual(["cancel", "confirm"]);
  });
});
