import { describe, expect, it } from "vitest";
import { AwsAuthError, awsCredentialsFor, awsRegionFor, awsSigningKey, parseAwsIni, readAwsProfile, signAwsRequest, type AwsSdkModule } from "./aws-auth.js";

// The AWS Signature Version 4 test suite (aws-sig-v4-test-suite) uses these credentials, region, service and time.
const SUITE = { credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" }, region: "us-east-1", service: "service", now: new Date("2015-08-30T12:36:00Z") };
const suite = (method: string, url: string, headers: Record<string, string> = {}, body = "") => signAwsRequest({ ...SUITE, method, url, headers, body });

describe("SigV4 signing (AWS test vectors)", () => {
  it("derives the documented signing key", () => {
    // From the AWS documentation "Examples of how to derive a signing key for Signature Version 4".
    expect(awsSigningKey("wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", "20120215", "us-east-1", "iam").toString("hex")).toBe("f4780e2d9f65fa895f9c67b32ce1baf0b0d8a43505a000a1a9e090d414db404d");
  });
  it("get-vanilla", () => {
    const signed = suite("GET", "https://example.amazonaws.com/");
    expect(signed.canonicalRequest).toBe("GET\n/\n\nhost:example.amazonaws.com\nx-amz-date:20150830T123600Z\n\nhost;x-amz-date\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(signed.headers["authorization"]).toBe("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
  });
  it("post-vanilla", () => {
    expect(suite("POST", "https://example.amazonaws.com/").signature).toBe("5da7c1a2acd57cee7505fc6676e4e544621c30862966e37dddb68e92efbe5d6b");
  });
  it("get-vanilla-query-order-key-case (query parameters are sorted)", () => {
    expect(suite("GET", "https://example.amazonaws.com/?Param2=value2&Param1=value1").signature).toBe("b97d918cfa904a5beff61c982a1b6f458b799221646efd99d3219ec94cdf2500");
  });
  it("post-x-www-form-urlencoded (signed content-type and body hash)", () => {
    expect(suite("POST", "https://example.amazonaws.com/", { "Content-Type": "application/x-www-form-urlencoded" }, "Param1=value1").signature).toBe("ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a");
  });
  it("the IAM ListUsers example from the AWS documentation", () => {
    const signed = signAwsRequest({ ...SUITE, service: "iam", method: "GET", url: "https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08", headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" }, body: "" });
    expect(signed.signature).toBe("5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7");
  });
  it("adds and signs the session token, and encodes path segments twice for Bedrock", () => {
    const signed = signAwsRequest({ ...SUITE, credentials: { ...SUITE.credentials, sessionToken: "TOKEN" }, service: "bedrock", method: "POST", url: `https://bedrock-runtime.us-east-1.amazonaws.com/model/${encodeURIComponent("anthropic.claude-3:0")}/converse`, headers: { "content-type": "application/json" }, body: "{}" });
    expect(signed.headers["x-amz-security-token"]).toBe("TOKEN");
    expect(signed.headers["authorization"]).toContain("SignedHeaders=content-type;host;x-amz-date;x-amz-security-token");
    expect(signed.canonicalRequest.split("\n")[1]).toBe("/model/anthropic.claude-3%253A0/converse");
  });
  it("matches the AWS SDK signer (@smithy/signature-v4) for a Bedrock Converse request", () => {
    // Expected value produced once with @smithy/signature-v4 5.7.5 for the same request, credentials and time.
    const body = "{}";
    const signed = signAwsRequest({ ...SUITE, credentials: { ...SUITE.credentials, sessionToken: "TOKEN" }, service: "bedrock", method: "POST", url: "https://bedrock-runtime.us-east-1.amazonaws.com/model/anthropic.claude-3%3A0/converse", headers: { "content-type": "application/json", "x-amz-content-sha256": "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a" }, body });
    expect(signed.signature).toBe("eb001fd2aa2987784b6453e1d902c44ceaf60400e299e950bba0e003216baa46");
  });
});

// The product joins with node:path, so on Windows it asks for \home\u\.aws\credentials.
const files = (map: Record<string, string>) => ({ readFile: (path: string) => map[path.replaceAll("\\", "/")] });
const HOME = { HOME: "/home/u" };

describe("profiles and regions", () => {
  it("parses ini sections and ignores comments and nested keys", () => {
    const ini = parseAwsIni("# c\n[default]\naws_access_key_id = AKIA1 ; note\ns3 =\n  max_concurrent_requests = 5\n[profile dev]\nregion=eu-west-1\n");
    expect(ini.get("default")).toEqual({ aws_access_key_id: "AKIA1", s3: "" });
    expect(ini.get("profile dev")).toEqual({ region: "eu-west-1" });
  });
  it("reads keys from the credentials file and region from the config file", () => {
    const profile = readAwsProfile("dev", HOME, files({ "/home/u/.aws/credentials": "[dev]\naws_access_key_id=AKIADEV\naws_secret_access_key=s3cret\n", "/home/u/.aws/config": "[profile dev]\nregion = eu-central-1\n" }));
    expect(profile).toEqual({ name: "dev", credentials: { accessKeyId: "AKIADEV", secretAccessKey: "s3cret" }, region: "eu-central-1" });
    expect(readAwsProfile("sso", HOME, files({ "/home/u/.aws/config": "[profile sso]\nsso_session = corp\n" })).sdkSource).toBe("sso_session");
    expect(() => readAwsProfile("bad name", HOME, files({}))).toThrow(AwsAuthError);
  });
  it("finds the region in order: literal, regionEnv, AWS_REGION, AWS_DEFAULT_REGION, profile", () => {
    const opts = files({ "/home/u/.aws/config": "[default]\nregion = ap-south-1\n" });
    expect(awsRegionFor({ region: "us-west-2", regionEnv: "R" }, { ...HOME, R: "eu-west-1" }, opts)).toBe("us-west-2");
    expect(awsRegionFor({ regionEnv: "R" }, { ...HOME, R: "eu-west-1" }, opts)).toBe("eu-west-1");
    expect(() => awsRegionFor({ regionEnv: "R" }, HOME, opts)).toThrow(/R is not set/);
    expect(awsRegionFor({}, { ...HOME, AWS_DEFAULT_REGION: "us-east-2" }, opts)).toBe("us-east-2");
    expect(awsRegionFor({}, HOME, opts)).toBe("ap-south-1");
    expect(() => awsRegionFor({}, HOME, files({}))).toThrow(/no AWS region/);
    expect(() => awsRegionFor({ region: "Mars" }, HOME, opts)).toThrow(/not an AWS region/);
  });
});

describe("credential chain", () => {
  const noSdk = async (): Promise<AwsSdkModule> => { throw new Error("Cannot find module"); };
  it("uses environment keys unless a profile is chosen", async () => {
    const env = { ...HOME, AWS_ACCESS_KEY_ID: "AKIAENV", AWS_SECRET_ACCESS_KEY: "envsecret", AWS_SESSION_TOKEN: "tok" };
    const opts = { ...files({ "/home/u/.aws/credentials": "[dev]\naws_access_key_id=AKIADEV\naws_secret_access_key=devsecret\n" }), loadSdk: noSdk };
    expect(await awsCredentialsFor({}, env, opts).credentials()).toEqual({ accessKeyId: "AKIAENV", secretAccessKey: "envsecret", sessionToken: "tok" });
    expect((await awsCredentialsFor({ profile: "dev" }, env, opts).credentials()).accessKeyId).toBe("AKIADEV");
    expect((await awsCredentialsFor({}, { ...env, AWS_PROFILE: "dev" }, opts).credentials()).accessKeyId).toBe("AKIADEV");
  });
  it("falls back to the optional SDK for SSO and similar profiles, caching until near expiry", async () => {
    let now = 0; const calls: unknown[] = [];
    const sdk: AwsSdkModule = { fromNodeProviderChain: init => { calls.push(init); return async () => ({ accessKeyId: `AKIA${calls.length}`, secretAccessKey: "x", sessionToken: "t", expiration: new Date(now + 3_600_000) }); } };
    const provider = awsCredentialsFor({ profile: "sso" }, HOME, { ...files({ "/home/u/.aws/config": "[profile sso]\nsso_session = corp\n" }), loadSdk: async () => sdk, now: () => now });
    const first = await provider.credentials();
    expect(first.sessionToken).toBe("t");
    expect(calls).toEqual([{ profile: "sso" }]);
    expect(await provider.credentials()).toBe(first);
    now += 3_400_000;
    expect(await provider.credentials()).not.toBe(first);
  });
  it("explains how to install the SDK or export keys when it is missing, without secrets", async () => {
    const sso = awsCredentialsFor({ profile: "sso" }, HOME, { ...files({ "/home/u/.aws/config": "[profile sso]\nsso_session = corp\n" }), loadSdk: noSdk });
    await expect(sso.credentials()).rejects.toThrow(/@aws-sdk\/credential-provider-node.*aws configure export-credentials --profile sso/);
    const none = awsCredentialsFor({}, HOME, { ...files({}), loadSdk: noSdk });
    await expect(none.credentials()).rejects.toThrow(/no AWS credentials found/);
  });
  it("reports a failing chain without echoing more than a short message", async () => {
    const sdk: AwsSdkModule = { fromNodeProviderChain: () => async () => { throw new Error("Could not load credentials from any providers"); } };
    await expect(awsCredentialsFor({}, HOME, { ...files({}), loadSdk: async () => sdk }).credentials()).rejects.toThrow(/found no usable credentials.*Could not load credentials/);
  });
  it("does not repopulate cache from a stale in-flight resolution after invalidate()", async () => {
    let release!: () => void;
    let calls = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const sdk: AwsSdkModule = {
      fromNodeProviderChain: () => async () => {
        calls++;
        if (calls === 1) await gate;
        return { accessKeyId: `AKIA${calls}`, secretAccessKey: `SEC${calls}` };
      },
    };
    const source = awsCredentialsFor({}, HOME, { ...files({}), loadSdk: async () => sdk });
    const first = source.credentials();
    source.invalidate();
    release();
    await first;
    const refreshed = await source.credentials();
    expect(refreshed).toEqual({ accessKeyId: "AKIA2", secretAccessKey: "SEC2" });
  });
});
