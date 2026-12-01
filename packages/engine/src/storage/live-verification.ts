/**
 * Live verification of a finding: a replay recipe (what to send to a running preview) and the live verdict (what came
 * back). Both sit next to the finding in one column and never touch the static `modelVerification` verdict: a live miss
 * must not overwrite a code-based true-positive.
 *
 * A recipe is data, not a script. Methods are GET, HEAD and OPTIONS only, the path is relative to the target origin,
 * and the matcher is one of three deterministic kinds. Everything is bounded, so a model-drafted recipe cannot smuggle
 * in another host, another header line or a large payload.
 */
import { z } from "zod";
import { parseJsonObjectColumn } from "./finding-helpers.js";

export const REPLAY_METHODS = ["GET", "HEAD", "OPTIONS"] as const;
export const LIVE_VERDICTS = ["confirmed", "not-reproduced", "blocked"] as const;
export type LiveVerdict = typeof LIVE_VERDICTS[number];

export const MAX_RECIPE_PATH = 2048;
export const MAX_RECIPE_HEADERS = 20;
export const MAX_RECIPE_VALUE = 1024;
export const MAX_MATCH_TEXT = 256;

const FORBIDDEN_HEADERS = new Set(["host", "content-length", "transfer-encoding", "connection", "upgrade", "te", "trailer", "expect"]);
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
// Printable ASCII and tab only: no CR, LF, NUL or other control characters, so a value can never end its header line.
const SAFE_VALUE = /^[\t\x20-\x7e]*$/;

const headerName = z.string().regex(TOKEN, "is not a valid header name").refine(name => !FORBIDDEN_HEADERS.has(name.toLowerCase()), "is not allowed in a recipe");
const headerValue = z.string().max(MAX_RECIPE_VALUE).regex(SAFE_VALUE, "must be printable ASCII on one line");

const pathSchema = z.string().min(1).max(MAX_RECIPE_PATH)
  .refine(path => path.startsWith("/") && !path.startsWith("//"), "must start with a single '/' and not be an absolute URL: a recipe path is relative to the target origin")
  .refine(path => !/[\s\\]/.test(path) && /^[\x21-\x7e]*$/.test(path), "must not contain whitespace, backslashes or non-ASCII characters (percent-encode them)")
  .refine(path => !path.includes("#"), "must not contain a fragment");

// A credential header carries `$NAME` (read from the environment at run time), never the secret itself: the recipe is
// stored in the findings database and printed, so a literal token would be saved and leaked with it.
const CREDENTIAL_HEADERS = /^(?:authorization|proxy-authorization|cookie|x-api-key|api-key|x-auth-token|x-access-token|x-csrf-token|x-amz-security-token)$/i;
const ENV_REFERENCE = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;

/** The variable names a header value reads: `$NAME` or `${NAME}`, alone or inside a larger value like `Bearer $NAME`. */
export function headerEnvNames(value: string): string[] {
  return [...value.matchAll(ENV_REFERENCE)].map(match => (match[1] ?? match[2])!);
}

/**
 * Expand every reference in a header value through `lookup`. A `$` not followed by a name stays literal. Returns the
 * expanded value and the names it read, so the caller can check each one before it reads the environment.
 */
export function expandHeaderValue(value: string, lookup: (name: string) => string): string {
  return value.replace(ENV_REFERENCE, (_all, braced?: string, bare?: string) => lookup((braced ?? bare)!));
}

// What may surround a reference in a credential header: separators and one label per reference (`Bearer `, `session=`,
// `; sid=`). Anything longer could be a piece of the secret itself, so `Bearer abc` and `abc$TOKEN` are refused.
const LABEL_AROUND_REFERENCE = /^[ ;,:]*(?:[A-Za-z][A-Za-z0-9_.-]*[ =:])?$/;

/** A credential value is acceptable when it reads the environment and carries no literal secret text around the references. */
function isCredentialReference(value: string): boolean {
  if (headerEnvNames(value).length === 0) return false;
  return value.split(ENV_REFERENCE).filter((_part, index) => index % 3 === 0).every(literal => LABEL_AROUND_REFERENCE.test(literal));
}

const headersSchema = z.record(headerName, headerValue)
  .refine(headers => Object.keys(headers).length <= MAX_RECIPE_HEADERS, `has more than ${MAX_RECIPE_HEADERS} headers`)
  .refine(headers => Object.entries(headers).every(([name, value]) => !CREDENTIAL_HEADERS.test(name) || isCredentialReference(value)), "a credential header (Authorization, Cookie, API key and token headers) must be an environment reference such as $ZERO_LIVE_TOKEN or Bearer $ZERO_LIVE_TOKEN, not the secret itself");

const requestShape = {
  method: z.enum(REPLAY_METHODS).default("GET"),
  path: pathSchema,
  headers: headersSchema.optional(),
};
const requestSchema = z.object(requestShape).strict();

const matcherSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("status"), equals: z.number().int().min(100).max(599) }).strict(),
  z.object({ type: z.literal("body-contains"), text: z.string().min(1).max(MAX_MATCH_TEXT) }).strict(),
  z.object({ type: z.literal("header-equals"), name: z.string().regex(TOKEN), value: z.string().max(MAX_RECIPE_VALUE).regex(SAFE_VALUE) }).strict(),
]);

/**
 * `method`, `path` and `headers` are the attack request; `expect` must hold on its response. `baseline` (the request
 * without the attack) and `control` (the attack's counterpart that should not trigger the bug) must not match `expect`.
 */
export const replayRecipeSchema = z.object({
  ...requestShape,
  expect: matcherSchema,
  baseline: requestSchema.optional(),
  control: requestSchema.optional(),
}).strict();

export type ReplayRequest = z.infer<typeof requestSchema>;
export type ReplayMatcher = z.infer<typeof matcherSchema>;
export type ReplayRecipe = z.infer<typeof replayRecipeSchema>;

export class RecipeError extends Error {
  constructor(message: string) { super(message); this.name = "RecipeError"; }
}

/** The recipe, or a `RecipeError` naming the first problem. Strict: unknown keys, other methods and absolute URLs are refused. */
export function validateReplayRecipe(value: unknown): ReplayRecipe {
  const parsed = replayRecipeSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0]!;
  const where = issue.path.length ? issue.path.join(".") : "recipe";
  const reason = issue.code === "invalid_value" && issue.path.at(-1) === "method" ? `must be one of ${REPLAY_METHODS.join(", ")}` : issue.message;
  throw new RecipeError(`Invalid replay recipe: ${where} ${reason}`);
}

/** What one live check found. Evidence is status codes and a short trimmed excerpt; never request headers or credentials. */
export interface LiveVerification {
  verdict: LiveVerdict;
  /** Why, in one sentence. For `blocked`, what stopped the run. */
  reason: string;
  /** The origin that was tested. */
  target: string;
  checkedAt: string;
  requests: number;
  evidence?: { baselineStatus?: number; attackStatus?: number; controlStatus?: number; matched?: string };
}

const evidenceSchema = z.object({
  baselineStatus: z.number().int().optional(), attackStatus: z.number().int().optional(), controlStatus: z.number().int().optional(), matched: z.string().max(400).optional(),
}).partial();
const liveSchema = z.object({
  verdict: z.enum(LIVE_VERDICTS), reason: z.string().max(500), target: z.string().max(300), checkedAt: z.string(), requests: z.number().int().min(0), evidence: evidenceSchema.optional(),
});

/** The stored column: both parts optional, each read alone so one bad part never hides the other. */
export interface FindingLiveVerification { recipe?: ReplayRecipe; live?: LiveVerification }

export function parseFindingLiveVerification(value: unknown): FindingLiveVerification | undefined {
  const parsed = parseJsonObjectColumn(value);
  if (!parsed) return undefined;
  const recipe = replayRecipeSchema.safeParse(parsed.recipe);
  const live = liveSchema.safeParse(parsed.live);
  if (!recipe.success && !live.success) return undefined;
  return { ...(recipe.success ? { recipe: recipe.data } : {}), ...(live.success ? { live: live.data as LiveVerification } : {}) };
}

export function serializeFindingLiveVerification(value: FindingLiveVerification): string {
  const usable = parseFindingLiveVerification(value);
  if (!usable) throw new Error("Not a usable live verification record.");
  return JSON.stringify(usable);
}
