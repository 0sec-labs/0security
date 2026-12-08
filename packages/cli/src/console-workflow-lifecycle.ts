import { isWorkflowReadTool, type ConsoleSessionConfig } from "@0/engine";

type Lifecycle = NonNullable<ConsoleSessionConfig["workflowLifecycle"]>;

/** Capture the existing lifecycle ceiling on the host side of a private worker pipe. */
export function sealConsoleWorkflowLifecycle(lifecycle: Lifecycle): (...args: unknown[]) => unknown {
  const readOnly = lifecycle.readOnly === true;
  return (...args) => {
    const [name, input] = args;
    if (args.length !== 2 || typeof name !== "string" || !input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("Invalid workflow lifecycle callback");
    }
    if (readOnly && !isWorkflowReadTool(name)) throw new Error("This session allows workflow lookups only.");
    return lifecycle.invoke(name, input as Record<string, unknown>);
  };
}
