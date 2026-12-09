#!/usr/bin/env bash
# Checks that do not bound the value. Each marked command must still be reported.

prefix_without_dotdot_check() {
  [[ "$1" == /tmp/scratch/* ]] || return 1
  rm -rf -- "$1" # FLAG bash/taint-path-traversal
}

prefix_without_trailing_slash() {
  [[ "$1" == /tmp/scratch* && "$1" != *..* ]] || return 1
  rm -rf -- "$1" # FLAG bash/taint-path-traversal
}

guard_that_does_not_stop() {
  [[ "$1" == /tmp/scratch/* && "$1" != *..* ]] || echo "bad path"
  rm -rf -- "$1" # FLAG bash/taint-path-traversal
}

guard_only_in_one_branch() {
  if [ -n "$MODE" ]; then
    [[ "$1" == /tmp/scratch/* && "$1" != *..* ]] || return 1
  fi
  rm -rf -- "$1" # FLAG bash/taint-path-traversal
}

case_without_rejecting_default() {
  case "$1" in
    /tmp/scratch/a|/tmp/scratch/b) ;;
  esac
  rm -rf -- "$1" # FLAG bash/taint-path-traversal
}

host_prefix_without_slash() {
  case "$1" in
    https://example.com*) ;;
    *) exit 1 ;;
  esac
  curl --fail "$1" # FLAG bash/taint-ssrf
}

path_prefix_is_not_a_command_allowlist() {
  [[ "$1" == /opt/app/* && "$1" != *..* ]] || exit 1
  eval "$1" # FLAG bash/taint-command-injection
}

guard_then_shift() {
  [[ "$1" == /tmp/scratch/* && "$1" != *..* ]] || return 1
  shift
  rm -rf -- "$1" # FLAG bash/taint-path-traversal
}
