import { WorkspaceModeProvider } from "@/components/workspace-mode";
import { OperationsApp } from "@/pages/operations-app";


export function App() {
  return (
    <WorkspaceModeProvider><OperationsApp /></WorkspaceModeProvider>
  );
}
