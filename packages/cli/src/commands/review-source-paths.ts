import { basename } from "node:path";
import { isInventorySourceFile, isDeploymentConfigFileName, isJavaBuildFileName } from "@0/engine";

export function isPiReviewSourceFile(path: string): boolean {
  return isInventorySourceFile(basename(path));
}

export function isJavaBuildFile(path: string): boolean {
  return isJavaBuildFileName(basename(path));
}

export function isDeploymentConfig(path: string): boolean {
  return isDeploymentConfigFileName(basename(path));
}
