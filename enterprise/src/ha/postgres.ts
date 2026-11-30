// Licensed under MIT OR Apache-2.0 (see LICENSING.md). Open stub: the enterprise edition replaces this file with the real implementation.
import { editionRequired } from "../edition.js";
import type { HaDatabaseConfig } from "./index.js";

/** The slice of a PostgreSQL pool the open code touches. The enterprise edition returns a real pool. */
export interface HaPool {
  end(): Promise<void>;
}
export interface ConnectOptions {
  schema?: string;
  max?: number;
}
export function createHaPool(_config: HaDatabaseConfig, _options?: ConnectOptions): HaPool {
  return editionRequired("High availability");
}
export function setHaSchema(_config: HaDatabaseConfig, _schema: string, _action: "create" | "drop"): Promise<void> {
  return editionRequired("High availability");
}
