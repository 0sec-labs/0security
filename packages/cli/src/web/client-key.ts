// The key a per-client limit counts under. One host on IPv6 usually holds a whole /64 and can send from any address in
// it, so keying a limit on the full address gives that host a fresh budget per address.

/** An IPv4 address as is, an IPv4-mapped IPv6 address as IPv4, and any other IPv6 address as its /64 (a client owns a whole /64). */
export function throttleKey(address: string): string {
  const ip = address.trim().toLowerCase().replace(/%.*$/, "");
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped) return mapped[1]!;
  if (!ip.includes(":")) return ip.slice(0, 64);
  const [head = "", tail] = ip.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const groups = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map(group => group.padStart(4, "0")).join(":")}::/64`.slice(0, 64);
}
