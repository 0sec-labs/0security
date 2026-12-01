// Licensed under the 0security Enterprise License. See enterprise/LICENSE.
//
// The gate for the native Bitbucket integration (`bitbucket-native`): the pull request review trigger (`0 sentinels
// bitbucket review` and `watch`, and the Bitbucket Sentinel trigger in the web server) and fix pull requests opened on
// Bitbucket. Both write to Bitbucket (comments, reports, pull requests), so they need a valid license or one in its
// grace period; a license past grace stops them, like any paid write. Nothing here touches the free harness: `0 scan`
// in Bitbucket Pipelines, the Bitbucket Pipe, Code Insights upload from CI and `findings upload` never call this gate.
import { PRODUCTION_PUBLIC_KEYS, hasFeature, requireFeature, type PublicKeys } from "../license.js";

type Env = Record<string, string | undefined>;

export const BITBUCKET_NATIVE_FEATURE = "bitbucket-native" as const;

/** What stays free, said wherever the gate refuses so nobody thinks their pipeline broke. */
export const BITBUCKET_FREE_NOTE = "The Bitbucket Pipe, 0 scan in Bitbucket Pipelines and Code Insights upload from CI stay free and need no key.";

/** Why the native Bitbucket integration is refused, or null when allowed. The message names the feature and the enterprise page. */
export function bitbucketNativeRefusal(env: Env = process.env, now: Date = new Date(), keys: PublicKeys = PRODUCTION_PUBLIC_KEYS): string | null {
  if (hasFeature(BITBUCKET_NATIVE_FEATURE, env, now, keys)) return null;
  const why = requireFeature(BITBUCKET_NATIVE_FEATURE, env, now, keys) ?? "The native Bitbucket integration needs an enterprise license.";
  return `${BITBUCKET_NATIVE_FEATURE}: ${why} ${BITBUCKET_FREE_NOTE}`;
}
