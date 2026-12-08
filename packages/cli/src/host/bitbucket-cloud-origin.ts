/**
 * Bitbucket Cloud git hosts. HTTPS clones use bitbucket.org. SSH clones moved to ssh.bitbucket.org
 * (git@bitbucket.org is refused now), and altssh.bitbucket.org serves SSH on port 443 for networks that block 22.
 */
const CLOUD_SSH_HOSTS = new Set(["bitbucket.org", "ssh.bitbucket.org", "altssh.bitbucket.org"]);

/** True when a parsed git origin points at Bitbucket Cloud. */
export function isBitbucketCloudOrigin(url: URL): boolean {
  return url.hostname === "bitbucket.org" || (url.protocol === "ssh:" && CLOUD_SSH_HOSTS.has(url.hostname));
}

/**
 * Whether a Cloud origin uses an allowed protocol and port: HTTPS on the default port, or SSH on 22,
 * except altssh.bitbucket.org which serves SSH only on 443. HTTP and any other port are refused.
 */
export function bitbucketCloudPortAllowed(url: URL): boolean {
  if (url.protocol === "https:") return !url.port;
  if (url.protocol !== "ssh:") return false;
  if (url.hostname === "altssh.bitbucket.org") return url.port === "443";
  return !url.port || url.port === "22";
}
