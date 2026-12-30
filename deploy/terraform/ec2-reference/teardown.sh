#!/usr/bin/env bash
# Remove the 0 reference deployment: export the audit log and copy it here, run `terraform destroy`,
# then delete the SSM parameters. Safe to run again after a partial run: each step skips what is already done.
#
#   ./teardown.sh [--out DIR] [--region REGION] [--ssm-prefix /zero/] [--skip-export] [--yes]
#
# Needs terraform and the AWS CLI with the rights that created the deployment. The audit log is read through
# SSM Run Command, so SSH can stay closed. This deletes the data volume: keep the exported file.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="$PWD"
REGION=""
SSM_PREFIX=""
SKIP_EXPORT=0
YES=0
CHUNK=20000
POLL="${TEARDOWN_POLL_SECONDS:-2}"

fail() { printf 'teardown: %s\n' "$*" >&2; exit 1; }
say() { printf 'teardown: %s\n' "$*" >&2; }
usage() { sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//' >&2; exit 2; }

while [ "$#" -gt 0 ]; do
  case "$1" in
    --out) OUT="${2:?--out needs a folder}"; shift 2 ;;
    --region) REGION="${2:?--region needs a value}"; shift 2 ;;
    --ssm-prefix) SSM_PREFIX="${2:?--ssm-prefix needs a value}"; shift 2 ;;
    --skip-export) SKIP_EXPORT=1; shift ;;
    --yes) YES=1; shift ;;
    -h|--help) usage ;;
    *) usage ;;
  esac
done

command -v terraform >/dev/null 2>&1 || fail "terraform is required"
command -v aws >/dev/null 2>&1 || fail "the AWS CLI is required"
mkdir -p "$OUT"

# Outputs exist while the state holds the deployment; after a finished destroy they are empty.
output() { terraform -chdir="$HERE" output -raw "$1" 2>/dev/null || true; }
INSTANCE_ID="$(output instance_id)"
# A run remembers the region and prefix next to the state, so a rerun after the destroy still finds the parameters.
REMEMBERED="${TEARDOWN_MEMORY:-$HERE/.teardown}"
remembered() { if [ -f "$REMEMBERED" ]; then sed -n "s/^$1=//p" "$REMEMBERED" | head -1; fi; }
[ -n "$REGION" ] || REGION="$(output region)"
[ -n "$REGION" ] || REGION="$(remembered region)"
[ -n "$REGION" ] || REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-}}"
[ -n "$REGION" ] || fail "no region in the Terraform state; pass --region"
[ -n "$SSM_PREFIX" ] || SSM_PREFIX="$(output ssm_prefix)"
[ -n "$SSM_PREFIX" ] || SSM_PREFIX="$(remembered ssm_prefix)"
[ -n "$SSM_PREFIX" ] || SSM_PREFIX="/zero/"
case "$SSM_PREFIX" in /*/) ;; *) fail "--ssm-prefix must start and end with a slash, for example /zero/" ;; esac
printf 'region=%s\nssm_prefix=%s\n' "$REGION" "$SSM_PREFIX" > "$REMEMBERED"

# A JSON string for one command line (the commands sent here hold no control characters).
json_string() { local s="${1//\\/\\\\}"; s="${s//\"/\\\"}"; printf '"%s"' "$s"; }

# Runs a shell command on the instance through SSM Run Command and prints its standard output.
remote() {
  local id status
  id="$(aws ssm send-command --region "$REGION" --instance-ids "$INSTANCE_ID" --document-name AWS-RunShellScript \
    --parameters "{\"commands\":[$(json_string "$1")]}" --query Command.CommandId --output text)"
  for _ in $(seq 1 180); do
    sleep "$POLL"
    status="$(aws ssm get-command-invocation --region "$REGION" --command-id "$id" --instance-id "$INSTANCE_ID" \
      --query Status --output text 2>/dev/null || echo Pending)"
    case "$status" in
      Success) aws ssm get-command-invocation --region "$REGION" --command-id "$id" --instance-id "$INSTANCE_ID" \
        --query StandardOutputContent --output text; return 0 ;;
      Pending|InProgress|Delayed) ;;
      *) aws ssm get-command-invocation --region "$REGION" --command-id "$id" --instance-id "$INSTANCE_ID" \
        --query StandardErrorContent --output text >&2 || true
         return 1 ;;
    esac
  done
  say "command $id did not finish"
  return 1
}

sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

# 1. Export the audit log and copy it here.
if [ "$SKIP_EXPORT" = 1 ]; then
  say "skipping the audit log export (--skip-export)"
elif [ -z "$INSTANCE_ID" ]; then
  say "no instance in the Terraform state; nothing to export"
elif [ -s "$OUT/audit-final-$INSTANCE_ID.ndjson" ]; then
  say "already exported: $OUT/audit-final-$INSTANCE_ID.ndjson"
else
  say "exporting the audit log on $INSTANCE_ID"
  summary="$(remote "/opt/zero/export-audit.sh")" || fail "the export failed on the instance; fix it, or pass --skip-export to destroy without it"
  size="$(printf '%s\n' "$summary" | awk '/^size /{print $2}' | tail -1)"
  want="$(printf '%s\n' "$summary" | awk '/^size /{print $4}' | tail -1)"
  if [ -z "$size" ] || [ -z "$want" ]; then fail "unexpected answer from the export: $summary"; fi
  part="$OUT/.audit-final-$INSTANCE_ID.b64.part"
  : > "$part"
  offset=1
  while [ "$offset" -le "$size" ]; do
    # Run Command returns at most 24000 characters of output, so the file comes over in pieces.
    remote "tail -c +$offset /data/audit-final.ndjson.gz.b64 | head -c $CHUNK" | tr -d '\n\r' >> "$part" \
      || fail "copying the audit log stopped at byte $offset; run teardown.sh again"
    offset=$((offset + CHUNK))
  done
  base64 -d < "$part" | gzip -dc > "$part.ndjson" || fail "the copied audit log does not decode; run teardown.sh again"
  [ "$(sha256 "$part.ndjson")" = "$want" ] || fail "the copied audit log does not match the instance (SHA-256); run teardown.sh again"
  chmod 600 "$part.ndjson"
  mv "$part.ndjson" "$OUT/audit-final-$INSTANCE_ID.ndjson"
  rm -f "$part"
  say "saved $OUT/audit-final-$INSTANCE_ID.ndjson ($(wc -l < "$OUT/audit-final-$INSTANCE_ID.ndjson" | tr -d ' ') events)"
fi

# 2. Destroy the infrastructure. A second run finds nothing to destroy.
say "running terraform destroy"
destroy_flags=(-input=false)
[ "$YES" = 1 ] && destroy_flags+=(-auto-approve)
terraform -chdir="$HERE" destroy "${destroy_flags[@]}"

# 3. Delete the SSM parameters, ten per call (the API limit).
names=()
while IFS= read -r name; do [ -n "$name" ] && names+=("$name"); done < <(
  aws ssm get-parameters-by-path --region "$REGION" --path "$SSM_PREFIX" --recursive \
    --query 'Parameters[*].Name' --output text | tr '\t' '\n' | grep -v '^None$' || true
)
if [ "${#names[@]}" -eq 0 ]; then
  say "no SSM parameters under $SSM_PREFIX"
else
  if [ "$YES" != 1 ]; then
    printf 'Delete %s SSM parameter(s) under %s in %s? Type yes: ' "${#names[@]}" "$SSM_PREFIX" "$REGION" >&2
    read -r answer
    [ "$answer" = yes ] || fail "kept the SSM parameters"
  fi
  for ((i = 0; i < ${#names[@]}; i += 10)); do
    aws ssm delete-parameters --region "$REGION" --names "${names[@]:i:10}" --output text >/dev/null
  done
  say "deleted ${#names[@]} SSM parameter(s) under $SSM_PREFIX"
fi

say "done. Remove the DNS record for the console yourself."
