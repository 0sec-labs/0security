#!/usr/bin/env bash
#
# ci-netns-live.sh — run the live Linux egress-netns and red-team sandbox tests as a non-root user with
# passwordless sudo, then assert the host is exactly as it was before (#819).
#
# The netns code creates namespaces and veths, inserts iptables rules and may flip
# net.ipv4.ip_forward as root. Plan-level tests use a fake `ip`; this is the one lane
# that runs the real commands. It must only run on a disposable machine (a GitHub-hosted
# runner or a throwaway container), never a developer host or a self-hosted runner.
# Needs: bubblewrap, iproute2, iptables, util-linux (setpriv), passwordless sudo, a non-root uid.
set -euo pipefail

[ "$(uname -s)" = Linux ] || { echo "::error::Linux only"; exit 1; }
[ "$(id -u)" != 0 ] || { echo "::error::run as a non-root user with passwordless sudo (the suite skips as root)"; exit 1; }
if [ "${ZERO_NETNS_LIVE_DISPOSABLE:-}" != 1 ]; then
  echo "::error::refusing to change namespaces, iptables and ip_forward: set ZERO_NETNS_LIVE_DISPOSABLE=1 on a disposable runner"
  exit 1
fi
sudo -n true

snapshot() {
  {
    echo "ip_forward=$(sudo sysctl -n net.ipv4.ip_forward)"
    echo "--- netns"; sudo ip netns list | sort
    # Azure accelerated networking can attach a hypervisor VF device (enP<digits>s<digit>)
    # mid-run, unrelated to our code; ignore only that name pattern.
    echo "--- links"; ip -o link show | awk -F': ' '{print $2}' | sed 's/@.*//' | grep -Ev '^enP[0-9]+s[0-9]+$' | sort
    echo "--- iptables filter+nat (counters stripped)"
    sudo iptables-save -t filter | grep -v '^[#:]' | sort
    sudo iptables-save -t nat | grep -v '^[#:]' | sort
  } 2>&1
}

before="$(snapshot)"
echo "::group::state before"; echo "$before"; echo "::endgroup::"

export ZERO_REQUIRE_NETNS_LIVE=1 DO_NOT_TRACK=1
status=0
pnpm --filter @0/engine exec vitest run \
  src/plugins/extensions/__tests__/netns-egress.test.ts \
  src/plugins/extensions/__tests__/netns-egress-plan.test.ts \
  src/plugins/extensions/__tests__/agent-run-egress.test.ts || status=$?
# The red-team sandbox under real bubblewrap (#1316): workspace copy, decoy home, trace out of reach, egress proxy.
# It needs no root and changes no host network state; a missing bwrap is an error here, not a skip.
ZERO_REQUIRE_REDTEAM_SANDBOX=1 pnpm --filter @0/engine exec vitest run src/redteam/isolation/isolation.live.test.ts src/redteam/isolation/isolation.test.ts || status=$?

after="$(snapshot)"
echo "::group::state after"; echo "$after"; echo "::endgroup::"

[ "$status" = 0 ] || { echo "::error::live netns tests failed (exit $status)"; exit "$status"; }

leftover="$(echo "$after" | grep -E '0sec-egr' || true)"
if [ -n "$leftover" ]; then echo "::error::leftover egress state after the run:"; echo "$leftover"; exit 1; fi
if [ "$before" != "$after" ]; then
  echo "::error::host network state changed across the run:"
  diff <(echo "$before") <(echo "$after") || true
  exit 1
fi
echo "netns live tests passed and the host state is unchanged"
