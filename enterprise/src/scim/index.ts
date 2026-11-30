// Licensed under MIT OR Apache-2.0 (see LICENSING.md). Open stub: the enterprise edition replaces this file with the real implementation.
import { editionRequired } from "../edition.js";

export const SCHEMA_USER = "urn:ietf:params:scim:schemas:core:2.0:User";
export const SCHEMA_GROUP = "urn:ietf:params:scim:schemas:core:2.0:Group";
export const SCHEMA_LIST = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
export const SCHEMA_ERROR = "urn:ietf:params:scim:api:messages:2.0:Error";
export const PATCH_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
export const MAX_PAGE = 200;
export const DEFAULT_PAGE = 100;

export class ScimError extends Error {
  readonly status: number;
  readonly scimType: string | undefined;
  constructor(status: number, scimType: string | undefined, message: string) {
    super(message);
    this.name = "ScimError";
    this.status = status;
    this.scimType = scimType;
  }
}

export type FilterNode =
  | { kind: "cmp"; path: string[]; op: string; value?: string | number | boolean | null; filter?: FilterNode }
  | { kind: "and" | "or"; left: FilterNode; right: FilterNode }
  | { kind: "not"; inner: FilterNode };

type Json = Record<string, unknown>;

export function parseFilter(_text: string): FilterNode {
  return editionRequired("SCIM provisioning");
}
export function matchesFilter(_node: FilterNode, _resource: unknown): boolean {
  return editionRequired("SCIM provisioning");
}
export function applyPatch(_resource: Json, _body: unknown, _options?: { booleanAttributes?: readonly string[] }): Json {
  return editionRequired("SCIM provisioning");
}
export function errorBody(status: number, detail: string, scimType?: string): { detail: string; scimType?: string | undefined; schemas: string[]; status: string } {
  return { schemas: [SCHEMA_ERROR], detail, ...(scimType ? { scimType } : {}), status: String(status) };
}
export function errorFrom(error: unknown): { status: number; body: ReturnType<typeof errorBody> } {
  if (error instanceof ScimError) return { status: error.status, body: errorBody(error.status, error.message, error.scimType) };
  return { status: 500, body: errorBody(500, "Internal error") };
}
export function paginate<T>(_all: readonly T[], _query: { startIndex?: string | null; count?: string | null }): { schemas: string[]; totalResults: number; startIndex: number; itemsPerPage: number; Resources: T[] } {
  return editionRequired("SCIM provisioning");
}
export function serviceProviderConfig(_documentationUri?: string): Json {
  return editionRequired("SCIM provisioning");
}
export function resourceTypes(_base: string): Json[] {
  return editionRequired("SCIM provisioning");
}
export function schemaDocuments(_base: string): Json[] {
  return editionRequired("SCIM provisioning");
}
