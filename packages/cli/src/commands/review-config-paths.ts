import { basename } from "node:path";

export function isJavaBuildFile(path: string): boolean {
  return /^(?:pom\.xml|build\.gradle(?:\.kts)?|libs\.versions\.toml)$/.test(basename(path));
}

export function isContainerOrProxyConfig(path: string): boolean {
  return /^(?:(?:Dockerfile|Containerfile)(?:\.[A-Za-z0-9_-]+)?|nginx\.conf|Caddyfile)$/.test(basename(path));
}
