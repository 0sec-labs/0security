/**
 * Bitbucket Cloud git hosts. HTTPS clones use bitbucket.org. SSH clones moved to ssh.bitbucket.org
 * (git@bitbucket.org is refused now), and altssh.bitbucket.org serves SSH on port 443 for networks that block 22.
 */
const CLOUD_SSH_HOSTS = new Set(["bitbucket.org", "ssh.bitbucket.org", "altssh.bitbucket.org"]);

/** True when a parsed git origin points at Bitbucket Cloud. */
export function isBitbucketCloudOrigin(url: URL): boolean {
  return url.hostname === "bitbucket.org" || (url.protocol === "ssh:" && CLOUD_SSH_HOSTS.has(url.hostname));
}

/** The only non-default port a Bitbucket Cloud origin may use: 443 on altssh.bitbucket.org. */
export function bitbucketCloudPortAllowed(url: URL): boolean {
  if (!url.port) return true;
  if (url.protocol !== "ssh:") return false;
  return url.port === "22" || (url.hostname === "altssh.bitbucket.org" && url.port === "443");
}
