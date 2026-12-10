import { basename } from "node:path";
import { isInventorySourceFile, isDeploymentConfigFileName } from "@0/engine";

export function isPiReviewSourceFile(path: string): boolean {
  return isInventorySourceFile(basename(path)) || /\.(?:hh|tf|sql|bash|ps1|psm1)$/iu.test(path);
}

export function isJavaBuildFile(path: string): boolean {
  return /^(?:pom\.xml|build\.gradle(?:\.kts)?|libs\.versions\.toml)$/.test(basename(path));
}

export function isDeploymentConfig(path: string): boolean {
  return isDeploymentConfigFileName(basename(path));
}
