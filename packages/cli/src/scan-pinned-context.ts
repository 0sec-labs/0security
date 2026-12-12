import type { SteeringFile } from "@0/engine/shared";
import { overviewSteering } from "./repo-overview.js";
import { readPinnedCommitText } from "./scan-pinned-source.js";

export type RepositoryContextMode = "threat-model" | "with-overview";

export async function readPinnedRepoContext(folder: string, head: string, mode: RepositoryContextMode): Promise<SteeringFile[]> {
  const threatModelPath = ".0/threat-model.md";
  const overviewPath = ".0/overview.md";
  const paths = mode === "with-overview" ? [threatModelPath, overviewPath] : [threatModelPath];
  const text = await readPinnedCommitText(folder, head, paths);
  const threatModel = text.get(threatModelPath);
  const overview = text.get(overviewPath);
  return [
    ...(threatModel !== undefined ? [{ name: "threat-model.md", text: threatModel }] : []),
    ...(overview !== undefined ? [overviewSteering(overview)] : []),
  ];
}
