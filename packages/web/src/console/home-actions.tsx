import { useWorkspaceMode } from "@/components/workspace-mode";
import { Database, FileText, ChevronDown, CodeXml, FileChartColumn, GitPullRequest } from "lucide-react";
import type { ConsoleSessionSnapshot } from "@0/engine/shared";
import { useBackendApi } from "@/api";
import { useTeamAccess } from "@/components/team-access";
import { Button } from "@/components/ui/button";
import { DropdownMenu } from "@/components/ui/dropdown-menu";
import { Tooltip } from "@/components/ui/tooltip";
import { Link, useLocation } from "react-router-dom";
import { withConfig } from "@/redteam/model";
import { openPrReviewSetup } from "@/lib/new-agent";
import { queueComposerPrefill } from "@/lib/composer-prefill";
import { queryKeys } from "@/queries";
import { AgentOnboarding } from "./agent-onboarding";
import { useQuery } from "@tanstack/react-query";
import { homeSuggestions, selectedWorkspacePath } from "./home-context";
import type { ProjectResponse } from "@/components/console-control/contracts";

export function HomeActions({ snapshot, canWrite }: { snapshot: ConsoleSessionSnapshot; canWrite: boolean }) {
  const { client, webFetchJson } = useBackendApi();
  const team = useTeamAccess();
  const mode = useWorkspaceMode();
  const config = new URLSearchParams(useLocation().search).get("config");
  const path = selectedWorkspacePath(snapshot);
  const project = useQuery({
    queryKey: queryKeys.chatHomeProject(
      client.backendId,
      team.user?.workspaceId,
      team.user?.userId,
      snapshot.session.id,
      path,
    ),
    enabled: mode === "appsec" && Boolean(path) && !snapshot.focusedFinding,
    staleTime: 15000,
    retry: false,
    queryFn: ({ signal }) =>
      webFetchJson<ProjectResponse>(`/api/console/project?path=${encodeURIComponent(path!)}`, { signal }),
  });
  const suggestions = homeSuggestions(
    snapshot,
    project.data && path ? { requestedPath: path, project: project.data } : undefined,
  );
  return (
    <div className="@container pt-3" role="group" aria-label="Quick actions">
      <div className="mx-auto grid max-w-md grid-cols-2 gap-2 @max-[300px]:grid-cols-1 @max-2xl:[&_button]:min-h-9 @2xl:flex @2xl:max-w-none @2xl:justify-center">
        {mode === "appsec" && canWrite && <>
          <DropdownMenu>
            <DropdownMenu.Trigger render={<Button variant="chip" size="sm" className="w-full @2xl:w-fit" />}>
              <CodeXml aria-hidden="true" />{snapshot.focusedFinding ? "Finding" : "Code review"}<ChevronDown aria-hidden="true" />
            </DropdownMenu.Trigger>
            <DropdownMenu.Content align="start">
              {suggestions.map(item => (
                <DropdownMenu.Item key={item.label} title={item.hint} onClick={() => queueComposerPrefill(item.prompt)}>
                  {item.label}
                </DropdownMenu.Item>
              ))}
            </DropdownMenu.Content>
          </DropdownMenu>
          <Tooltip content="Set up pull request reviews">
            <Button type="button" variant="chip" size="sm" className="w-full @2xl:w-fit" onClick={openPrReviewSetup}>
              <GitPullRequest aria-hidden="true" />PR reviews
            </Button>
          </Tooltip>
        </>}
        {mode === "ai" ? <>
          <Button variant="chip" size="sm" render={<Link to={withConfig("/evals", config)} />}><FileChartColumn />Evaluations</Button>
          <Button variant="chip" size="sm" render={<Link to={withConfig("/evals/datasets", config)} />}><Database />Datasets</Button>
          <Button variant="chip" size="sm" render={<Link to={withConfig("/evals/reports", config)} />}><FileText />Reports</Button>
        </> : <>
          <Button variant="chip" size="sm" render={<Link to="/reports" />}><FileText />Reports</Button>
          <AgentOnboarding />
        </>}
      </div>
    </div>
  );
}
