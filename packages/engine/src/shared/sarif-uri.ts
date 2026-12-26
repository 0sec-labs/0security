/** A remote source label such as `hf://owner/name@main` or `s3://bucket/key`. */
const URL_SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)(.*)$/s;
/** Characters a URI path may hold as they are (RFC 3986 sub-delims, ":" and "@"), so `@main` and `:tag` stay readable. */
const PATH_SAFE = /%(?:24|26|2B|2C|3B|3D|3A|40)/gi;
/**
 * The SARIF `artifactLocation.uri` of a file: forward slashes, each path segment percent-encoded so a file named
 * `review #1.pt` or `a%b.pkl` is not read as a fragment or an escape. A leading drive letter keeps its form. A remote
 * label keeps its scheme and the characters a URI path allows, and the file name appended to it is encoded the same way.
 */
export const sarifArtifactUri = (value: string): string => {
  const path = value.split("\\").join("/");
  const remote = URL_SCHEME.exec(path);
  if (remote) return remote[1] + remote[2]!.split("/").map(part => encodeURIComponent(part).replace(PATH_SAFE, decodeURIComponent)).join("/");
  return path.split("/").map((part, index) => index === 0 && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part)).join("/");
};
