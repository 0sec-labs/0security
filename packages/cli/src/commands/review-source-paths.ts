import { basename } from "node:path";
import { isInventorySourceFile } from "@0/engine";

export function isPiReviewSourceFile(path: string): boolean {
  return isInventorySourceFile(basename(path)) || /\.(?:hh|tf|sql|bash|ps1|psm1)$/iu.test(path);
}

export function isJavaBuildFile(path: string): boolean {
  return /^(?:pom\.xml|build\.gradle(?:\.kts)?|libs\.versions\.toml)$/.test(basename(path));
}

export function isDeploymentConfig(path: string): boolean {
  return /^(?:(?:Dockerfile|Containerfile)(?:\.[A-Za-z0-9_-]+)?|(?:nginx|httpd|apache2)\.conf|Caddyfile|[A-Za-z0-9_@.-]+\.(?:service|socket|device|mount|automount|swap|target|path|timer|slice|scope))$/.test(basename(path));
}
