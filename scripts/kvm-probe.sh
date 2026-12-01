#!/usr/bin/env bash
# Report whether this Linux host can run the SmolVM microVM profile: is /dev/kvm there, and can this user use it.
# Read-only. No network, no secrets, no VM is started. Always exits 0 so a "no" is recorded, not a failed job.
# Last line: "KVM-PROBE <UTC date> <verdict> label=<runner label> arch=<arch> kernel=<kernel>".
# Verdicts: usable | present-not-writable | absent | not-linux.
set -u
label="${1:-${KVM_PROBE_LABEL:-unknown}}"
date_utc="$(date -u +%Y-%m-%d)"
arch="$(uname -m 2>/dev/null || echo unknown)"
kernel="$(uname -r 2>/dev/null || echo unknown)"

if [ "$(uname -s)" != "Linux" ]; then
  echo "KVM-PROBE ${date_utc} not-linux label=${label} arch=${arch} kernel=${kernel}"
  exit 0
fi

echo "== /dev/kvm =="
ls -l /dev/kvm 2>&1 || true
echo "== user =="
id
echo "== writable by this user (test -w) =="
if [ -c /dev/kvm ] && [ -r /dev/kvm ] && [ -w /dev/kvm ]; then writable=yes; else writable=no; fi
echo "$writable"
echo "== kvm-ok =="
if command -v kvm-ok >/dev/null 2>&1; then kvm-ok 2>&1 || true; else echo "kvm-ok not installed"; fi
echo "== cpu virtualisation flags (vmx = Intel, svm = AMD) =="
grep -o -w -E 'vmx|svm' /proc/cpuinfo 2>/dev/null | sort | uniq -c || true
if [ "$arch" = "aarch64" ] || [ "$arch" = "arm64" ]; then echo "arm64: no vmx/svm flag; /dev/kvm is the only signal"; fi
echo "== nested virtualisation hints =="
for f in /sys/module/kvm_intel/parameters/nested /sys/module/kvm_amd/parameters/nested; do
  if [ -r "$f" ]; then echo "$f: $(cat "$f")"; fi
done
if command -v systemd-detect-virt >/dev/null 2>&1; then echo "systemd-detect-virt: $(systemd-detect-virt 2>&1 || true)"; fi
grep -q -w hypervisor /proc/cpuinfo 2>/dev/null && echo "cpu flag hypervisor: set (this host is itself a VM, so KVM here is nested)" || echo "cpu flag hypervisor: not set"
echo "== container hint =="
if [ -f /.dockerenv ] || grep -q -E 'docker|containerd|kubepods' /proc/1/cgroup 2>/dev/null; then echo "running inside a container"; else echo "no container marker found"; fi
echo "== tools the profile needs =="
for tool in setpriv smolvm; do
  if command -v "$tool" >/dev/null 2>&1; then echo "$tool: $(command -v "$tool")"; else echo "$tool: not found"; fi
done

if [ -c /dev/kvm ] && [ "$writable" = yes ]; then verdict=usable
elif [ -e /dev/kvm ]; then verdict=present-not-writable
else verdict=absent; fi
echo "KVM-PROBE ${date_utc} ${verdict} label=${label} arch=${arch} kernel=${kernel}"
exit 0
