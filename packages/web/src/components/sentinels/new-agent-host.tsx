import { useLocation, useNavigate } from "react-router-dom";
import { agentThreadHref } from "@/lib/agent-create-model";
import { setNewAgentOpen, useNewAgentPreset } from "@/lib/new-agent";
import { CreateSentinelDialog } from "./create-sentinel-dialog";

/** Keep profile setup inside Automations when started from its index. */
export function NewAgentHost() {
  const preset = useNewAgentPreset();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  return <CreateSentinelDialog open={preset !== null} initialPreset={preset ?? ""} onOpenChange={setNewAgentOpen} onCreated={sentinel => {
    setNewAgentOpen(false);
    if (pathname !== "/sentinels" || preset) navigate(agentThreadHref(sentinel.id));
  }} />;
}
