/**
 * AWS Signature Version 4 and the AWS credential chain for the `bedrock` target, without the AWS SDK.
 *
 * Signing is done here with node:crypto (HMAC-SHA256), following the published SigV4 steps: canonical request, string to sign,
 * derived signing key, Authorization header. Bedrock is not S3, so each path segment is URI-encoded a second time (a model id with
 * `:` is `%3A` on the wire and `%253A` in the canonical request), as the AWS SDK does.
 *
 * Credentials are found in the usual order, reading only local files and the environment:
 *  1. AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY (and AWS_SESSION_TOKEN), unless a profile was chosen (target `profile` or AWS_PROFILE);
 *  2. static keys of the profile (default `default`) in ~/.aws/credentials or ~/.aws/config (AWS_SHARED_CREDENTIALS_FILE, AWS_CONFIG_FILE);
 *  3. anything else (SSO, assume-role, credential_process, web identity, container and instance roles) through the optional package
 *     @aws-sdk/credential-provider-node, loaded only then. It is not bundled; without it the run says how to install it or how to
 *     export keys with `aws configure export-credentials`.
 *
 * Secrets: the secret key, session token and signature never appear in an error message.
 */
import { createHash, createHmac } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const AWS_REGION_NAME = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;
export const AWS_PROFILE_NAME = /^[A-Za-z0-9_.+@-]{1,128}$/;
export const AWS_SDK_CREDENTIALS_MODULE = "@aws-sdk/credential-provider-node";
const MAX_FILE_BYTES = 256 * 1024;
/** Refresh temporary credentials when they have less than this left. */
const REFRESH_MARGIN_MS = 5 * 60_000;

export class AwsAuthError extends Error { override name = "AwsAuthError"; }

export interface AwsCredentials { accessKeyId: string; secretAccessKey: string; sessionToken?: string; expiration?: Date }

const sha256Hex = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string): Buffer => createHmac("sha256", key).update(data, "utf8").digest();

/** RFC 3986 encoding as SigV4 wants it: everything but A-Z a-z 0-9 - _ . ~ is percent-encoded with upper-case hex. */
export const awsUriEncode = (value: string): string => encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** The key that signs requests for one day, region and service. */
export function awsSigningKey(secretAccessKey: string, dateStamp: string, region: string, service: string): Buffer {
  return hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, dateStamp), region), service), "aws4_request");
}

export interface AwsSignInput {
  method: string;
  url: string;
  /** Headers sent with the request; all of them are signed. `host` is added from the URL. */
  headers: Readonly<Record<string, string>>;
  body: string;
  region: string;
  service: string;
  credentials: AwsCredentials;
  now: Date;
  /** Encode each path segment again (every service but S3). Default true. */
  doubleEncodePath?: boolean;
}

export interface AwsSignature { headers: Record<string, string>; canonicalRequest: string; stringToSign: string; signature: string }

/** Signs one request. Returns the headers to send: the input headers plus host, x-amz-date, x-amz-security-token and authorization. */
export function signAwsRequest(input: AwsSignInput): AwsSignature {
  const url = new URL(input.url);
  const amzDate = input.now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const dateStamp = amzDate.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.headers)) headers[name.toLowerCase()] = value;
  headers["host"] = url.host;
  headers["x-amz-date"] = amzDate;
  if (input.credentials.sessionToken) headers["x-amz-security-token"] = input.credentials.sessionToken;
  delete headers["authorization"];
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map(name => `${name}:${headers[name]!.trim().replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = names.join(";");
  const segments = (url.pathname || "/").split("/");
  const canonicalPath = input.doubleEncodePath === false ? (url.pathname || "/") : segments.map(segment => awsUriEncode(segment)).join("/") || "/";
  const query = [...url.searchParams.entries()].map(([k, v]) => [awsUriEncode(k), awsUriEncode(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join("&");
  const canonicalRequest = [input.method.toUpperCase(), canonicalPath, query, canonicalHeaders, signedHeaders, sha256Hex(input.body)].join("\n");
  const scope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signature = createHmac("sha256", awsSigningKey(input.credentials.secretAccessKey, dateStamp, input.region, input.service)).update(stringToSign, "utf8").digest("hex");
  headers["authorization"] = `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { headers, canonicalRequest, stringToSign, signature };
}

/** Sections of an AWS ini file (credentials or config). Comments start with # or ;. Nested (indented) sub-keys are ignored. */
export function parseAwsIni(text: string): Map<string, Record<string, string>> {
  const sections = new Map<string, Record<string, string>>();
  let current: Record<string, string> | undefined;
  for (const raw of text.split(/\r?\n/)) {
    if (/^\s/.test(raw) && current && raw.trim()) continue;
    const line = raw.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const header = /^\[\s*([^\]]+?)\s*\]$/.exec(line);
    if (header) { current = sections.get(header[1]!) ?? {}; sections.set(header[1]!, current); continue; }
    const pair = /^([^=]+?)\s*=\s*(.*)$/.exec(line);
    if (pair && current) current[pair[1]!.toLowerCase()] = pair[2]!.replace(/\s+[#;].*$/, "").trim();
  }
  return sections;
}

export interface AwsFileOptions {
  /** Reads a file; returns undefined when it does not exist (tests). */
  readFile?(path: string): string | undefined;
}

type Env = Readonly<Record<string, string | undefined>>;
const home = (env: Env): string => env["HOME"]?.trim() || env["USERPROFILE"]?.trim() || homedir();
export const awsCredentialsPath = (env: Env): string => env["AWS_SHARED_CREDENTIALS_FILE"]?.trim() || join(home(env), ".aws", "credentials");
export const awsConfigPath = (env: Env): string => env["AWS_CONFIG_FILE"]?.trim() || join(home(env), ".aws", "config");

function defaultReadFile(path: string): string | undefined {
  let size: number;
  try { const stat = statSync(path); if (!stat.isFile()) return undefined; size = stat.size; } catch { return undefined; }
  if (size > MAX_FILE_BYTES) throw new AwsAuthError(`${path} is larger than ${MAX_FILE_BYTES / 1024} KB`);
  try { return readFileSync(path, "utf8"); } catch { throw new AwsAuthError(`${path} cannot be read`); }
}

/** Keys that mean a profile gets credentials some way other than static keys (only the AWS SDK resolves those). */
const SDK_ONLY_KEYS = ["sso_session", "sso_start_url", "role_arn", "credential_process", "web_identity_token_file", "credential_source", "login_session"];

export interface AwsProfile { name: string; credentials?: AwsCredentials; region?: string; /** The SDK-only setting that supplies credentials, if any (for messages). */ sdkSource?: string }

/** The chosen profile: the explicit name, else AWS_PROFILE, else `default`. */
export function awsProfileName(profile: string | undefined, env: Env): string {
  return profile?.trim() || env["AWS_PROFILE"]?.trim() || "default";
}

/** Reads one profile from the credentials and config files (credentials file wins for keys). Missing files are fine. */
export function readAwsProfile(name: string, env: Env, options: AwsFileOptions = {}): AwsProfile {
  if (!AWS_PROFILE_NAME.test(name)) throw new AwsAuthError(`"${name.slice(0, 40)}" is not an AWS profile name`);
  const read = options.readFile ?? defaultReadFile;
  const credFile = read(awsCredentialsPath(env)), configFile = read(awsConfigPath(env));
  const fromCreds = credFile ? parseAwsIni(credFile).get(name) : undefined;
  const config = configFile ? parseAwsIni(configFile) : undefined;
  const fromConfig = config?.get(name === "default" ? "default" : `profile ${name}`) ?? (name === "default" ? config?.get("profile default") : undefined);
  const merged = { ...fromConfig, ...fromCreds };
  const accessKeyId = merged["aws_access_key_id"], secretAccessKey = merged["aws_secret_access_key"], sessionToken = merged["aws_session_token"];
  const region = merged["region"] && AWS_REGION_NAME.test(merged["region"]) ? merged["region"] : undefined;
  const sdkSource = SDK_ONLY_KEYS.find(key => merged[key]);
  return {
    name,
    ...(accessKeyId && secretAccessKey ? { credentials: { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) } } : {}),
    ...(region ? { region } : {}),
    ...(sdkSource ? { sdkSource } : {}),
  };
}

export interface AwsRegionSpec { region?: string; regionEnv?: string; profile?: string }

/** The region: the literal `region`, else the variable `regionEnv` names, else AWS_REGION, AWS_DEFAULT_REGION, else the profile's region. */
export function awsRegionFor(spec: AwsRegionSpec, env: Env, options: AwsFileOptions = {}): string {
  const check = (value: string, where: string): string => { if (!AWS_REGION_NAME.test(value)) throw new AwsAuthError(`${where} is not an AWS region name`); return value; };
  if (spec.region) return check(spec.region, "region");
  if (spec.regionEnv) {
    const value = env[spec.regionEnv]?.trim();
    if (!value) throw new AwsAuthError(`${spec.regionEnv} is not set (the AWS region, for example us-east-1)`);
    return check(value, spec.regionEnv);
  }
  for (const name of ["AWS_REGION", "AWS_DEFAULT_REGION"]) { const value = env[name]?.trim(); if (value) return check(value, name); }
  const profile = readAwsProfile(awsProfileName(spec.profile, env), env, options);
  if (profile.region) return profile.region;
  throw new AwsAuthError(`no AWS region: set region (or regionEnv) on the target, set AWS_REGION, or add region to profile "${profile.name}"`);
}

export interface AwsCredentialProvider {
  /** Where the credentials come from, for notices (never a secret). */
  source: string;
  /** Current credentials; temporary ones are refreshed before they expire. Rejects with an AwsAuthError that holds no secret. */
  credentials(): Promise<AwsCredentials>;
  /** Drops cached credentials (after a 403), so the next call resolves them again. */
  invalidate(): void;
}

type SdkProvider = () => Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken?: string; expiration?: Date }>;
export interface AwsSdkModule { fromNodeProviderChain(init?: { profile?: string }): SdkProvider }

async function defaultLoadSdk(): Promise<AwsSdkModule> {
  return await import(/* @vite-ignore */ AWS_SDK_CREDENTIALS_MODULE) as AwsSdkModule;
}

export interface AwsCredentialOptions extends AwsFileOptions {
  /** Loads @aws-sdk/credential-provider-node (tests replace it). */
  loadSdk?(): Promise<AwsSdkModule>;
  now?(): number;
}

const fixed = (credentials: AwsCredentials, source: string): AwsCredentialProvider => ({ source, credentials: async () => credentials, invalidate: () => undefined });

/**
 * The credential provider for a target. Environment keys and static profile keys are read now (so a broken file stops the run
 * before anything is sent); every other source is resolved through the optional AWS SDK package at the first request.
 */
export function awsCredentialsFor(spec: { profile?: string }, env: Env, options: AwsCredentialOptions = {}): AwsCredentialProvider {
  const explicitProfile = spec.profile?.trim() || env["AWS_PROFILE"]?.trim();
  if (!explicitProfile) {
    const accessKeyId = env["AWS_ACCESS_KEY_ID"]?.trim(), secretAccessKey = env["AWS_SECRET_ACCESS_KEY"]?.trim(), sessionToken = env["AWS_SESSION_TOKEN"]?.trim();
    if (accessKeyId && secretAccessKey) return fixed({ accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) }, "environment keys (AWS_ACCESS_KEY_ID)");
  }
  const profile = readAwsProfile(awsProfileName(spec.profile, env), env, options);
  if (profile.credentials && !profile.sdkSource) return fixed(profile.credentials, `profile "${profile.name}"`);
  const now = options.now ?? Date.now;
  const loadSdk = options.loadSdk ?? defaultLoadSdk;
  let provider: SdkProvider | undefined;
  let cached: AwsCredentials | undefined;
  let inFlight: Promise<AwsCredentials> | undefined;
  let generation = 0;
  const missing = () => new AwsAuthError(profile.sdkSource
    ? `profile "${profile.name}" gets credentials through ${profile.sdkSource}, which needs the optional package ${AWS_SDK_CREDENTIALS_MODULE}. Install it where 0security runs (npm install -g ${AWS_SDK_CREDENTIALS_MODULE}), or export keys first: eval "$(aws configure export-credentials --profile ${profile.name} --format env)"`
    : `no AWS credentials found: set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, add keys to profile "${profile.name}" in ~/.aws/credentials, or set apiKeyEnv to a Bedrock API key. For SSO, assume-role, container or instance roles install ${AWS_SDK_CREDENTIALS_MODULE} where 0security runs.`);
  const resolveOnce = async (): Promise<AwsCredentials> => {
    if (!provider) {
      let sdk: AwsSdkModule;
      try { sdk = await loadSdk(); } catch { throw missing(); }
      if (typeof sdk?.fromNodeProviderChain !== "function") throw missing();
      provider = sdk.fromNodeProviderChain(explicitProfile ? { profile: profile.name } : {});
    }
    let found: Awaited<ReturnType<SdkProvider>>;
    try { found = await provider(); } catch (error) {
      const message = error instanceof Error ? error.message.replace(/\s+/g, " ").slice(0, 160) : "unknown error";
      throw new AwsAuthError(`the AWS credential chain found no usable credentials for profile "${profile.name}" (${message})`);
    }
    if (!found?.accessKeyId || !found.secretAccessKey) throw new AwsAuthError("the AWS credential chain returned no access key");
    return { accessKeyId: found.accessKeyId, secretAccessKey: found.secretAccessKey, ...(found.sessionToken ? { sessionToken: found.sessionToken } : {}), ...(found.expiration ? { expiration: found.expiration } : {}) };
  };
  return {
    source: `the AWS credential chain (profile "${profile.name}")`,
    credentials() {
      if (cached && (!cached.expiration || cached.expiration.getTime() - now() > REFRESH_MARGIN_MS)) return Promise.resolve(cached);
      if (!inFlight) {
        const currentGen = generation;
        const pending = resolveOnce()
          .then(fresh => {
            if (currentGen === generation) cached = fresh;
            return fresh;
          })
          .finally(() => {
            if (inFlight === pending) inFlight = undefined;
          });
        inFlight = pending;
      }
      return inFlight;
    },
    invalidate() {
      generation++;
      cached = undefined;
      inFlight = undefined;
    },
  };
}
