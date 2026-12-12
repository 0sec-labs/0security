import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { FindingsOrg } from "../src/components/findings/findings-org";
import type { OrgOverview } from "../src/components/findings/findings-org-model";
import { queryKeys } from "../src/queries";

it("renders the coverage and timestamp of a partial PR upload with no findings", () => {
  const client = new QueryClient();
  const importedAt = new Date().toISOString();
  client.setQueryData<OrgOverview>(queryKeys.findingsOrg(null), {
    available: true,
    canWrite: true,
    repos: ["acme/api"],
    findings: [],
    truncated: false,
    uploads: [{ id: "fx-test", repo: "acme/api", importedAt, coverageScope: "partial-pr" }],
    summary: { total: 0, open: 0, bySeverity: {}, byStatus: {}, byRepo: [], suppressions: [] },
  });
  const markup = renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(MemoryRouter, { initialEntries: ["/findings?view=org"] }, createElement(FindingsOrg))));
  expect(markup).toContain("Recent uploads");
  expect(markup).toContain("Partial PR review");
  expect(markup).toContain(`dateTime="${importedAt}"`);
  expect(markup).toContain("just now");
});
