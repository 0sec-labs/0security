#!/usr/bin/env bash
# Opt-in cluster test for several replicas on Kubernetes. Not part of CI: it needs kind, a local image build
# and an enterprise license with the feature ha: a real one, or a test one with ZERO_KIND_TEST_LICENSE=1.
#
#   ZERO_KIND_LICENSE_FILE=/path/to/license bash scripts/ha-kind.e2e.sh
#   pnpm build && ZERO_KIND_TEST_LICENSE=1 bash scripts/ha-kind.e2e.sh
#
# What it does, on a throwaway kind cluster (one control plane, three workers):
#   1. builds the image from deploy/docker/Dockerfile (or uses ZERO_KIND_IMAGE) and loads it into the cluster;
#   2. starts PostgreSQL 16 inside the cluster and installs deploy/helm/zero with deploy/helm/zero/ci/ha-values.yaml
#      (three replicas, one per node), pointed at that database;
#   3. runs a prober pod that calls the Service's /readyz twice a second for the rest of the test;
#   4. checks the PodDisruptionBudget (maxUnavailable 1, one disruption allowed with all replicas ready);
#   5. rolling upgrade: changes a pod annotation (or ZERO_KIND_UPGRADE_IMAGE), waits for the rollout;
#   6. drains the node of one replica: the eviction goes through the budget, a second eviction is refused while
#      that replica is down, then the node is uncordoned and the replica comes back;
#   7. fails when the prober saw more than ZERO_KIND_MAX_FAILED_PROBES failed calls (default 0);
#   8. freezes every PostgreSQL process from the node (SIGSTOP), checks that every replica answers 503 on /readyz,
#      thaws it and checks that every replica is ready again, without a restart.
#
# Options (environment):
#   ZERO_KIND_LICENSE_FILE    the enterprise license file (feature ha); required without ZERO_KIND_TEST_LICENSE
#   ZERO_KIND_TEST_LICENSE=1  test only: layers a bundle that also trusts the checked-in e2e test key
#                             (ZERO_E2E_TEST_LICENSE=1, needs a prior pnpm build) over the image as <tag>-testkey
#                             and signs a license with that key (scripts/ha-kind-test-license.mjs). Never push it.
#   ZERO_KIND_IMAGE           an image to use instead of building one (loaded into kind when present locally)
#   ZERO_KIND_UPGRADE_IMAGE   the image for the rolling upgrade; default: the same image with a new pod annotation
#   ZERO_KIND_CLUSTER         cluster name (default zero-ha); ZERO_KIND_KEEP=1 keeps it afterwards
#   ZERO_KIND_MAX_FAILED_PROBES  failed probe calls allowed during the upgrade and the drain (default 0)
#
# The load test is separate: scripts/ha-load.mjs, for example against a port-forward to this cluster.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CHART="$ROOT/deploy/helm/zero"
CLUSTER="${ZERO_KIND_CLUSTER:-zero-ha}"
NS=zero
RELEASE=zero
IMAGE="${ZERO_KIND_IMAGE:-zero-kind:local}"
MAX_FAILED="${ZERO_KIND_MAX_FAILED_PROBES:-0}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/zero-ha-kind.XXXXXX")"

log() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nFAILED: %s\n' "$*" >&2; exit 1; }

for tool in kind kubectl helm docker; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is not installed"
done
TEST_LICENSE="${ZERO_KIND_TEST_LICENSE:-}"
if [[ "$TEST_LICENSE" != 1 ]]; then
  [[ -n "${ZERO_KIND_LICENSE_FILE:-}" && -r "${ZERO_KIND_LICENSE_FILE}" ]] \
    || fail "set ZERO_KIND_LICENSE_FILE to a readable enterprise license file with the feature ha, or ZERO_KIND_TEST_LICENSE=1"
fi

cleanup() {
  local status=$?
  if [[ $status -ne 0 ]]; then
    echo "--- pods" >&2; kubectl -n "$NS" get pods -o wide >&2 || true
    echo "--- events" >&2; kubectl -n "$NS" get events --sort-by=.lastTimestamp 2>/dev/null | tail -n 30 >&2 || true
    echo "--- prober" >&2; kubectl -n "$NS" logs zero-prober --tail=40 >&2 || true
  fi
  if [[ "${ZERO_KIND_KEEP:-}" == 1 ]]; then
    echo "Kept cluster $CLUSTER (kubectl context kind-$CLUSTER)."
  else
    kind delete cluster --name "$CLUSTER" >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK"
  exit $status
}
trap cleanup EXIT

# ---- cluster --------------------------------------------------------------------------------------------------
log "Creating kind cluster $CLUSTER (1 control plane, 3 workers)"
cat >"$WORK/kind.yaml" <<'EOF'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
networking:
  podSubnet: 10.244.0.0/16
nodes:
  - role: control-plane
  - role: worker
  - role: worker
  - role: worker
EOF
kind create cluster --name "$CLUSTER" --config "$WORK/kind.yaml" --wait 180s
kubectl config use-context "kind-$CLUSTER" >/dev/null

# ---- image ----------------------------------------------------------------------------------------------------
if [[ -z "${ZERO_KIND_IMAGE:-}" ]]; then
  log "Building $IMAGE from deploy/docker/Dockerfile"
  docker build -f "$ROOT/deploy/docker/Dockerfile" -t "$IMAGE" "$ROOT"
fi
if [[ "$TEST_LICENSE" == 1 ]]; then
  log "Layering a test-key bundle over $IMAGE"
  mkdir -p "$WORK/testkey"
  (cd "$ROOT" && ZERO_E2E_TEST_LICENSE=1 ZERO_BUNDLE_OUTDIR="$WORK/testkey/dist" node scripts/bundle-cli.mjs >/dev/null)
  # Keep the image's own package files and node_modules; replace only the bundled code.
  rm -rf "$WORK/testkey/dist/node_modules" "$WORK/testkey/dist/package.json" "$WORK/testkey/dist/package-lock.json"
  cat >"$WORK/testkey/Dockerfile" <<DOCKERFILE
FROM $IMAGE
USER root
RUN rm -rf /app/dist/0.js /app/dist/chunks /app/dist/dashboard /app/dist/worker-assets /app/dist/formal-verify-specs /app/dist/cli-path-traversal-fixture.js
COPY dist/ /app/dist/
RUN chmod +x /app/dist/0.js
USER ubuntu
DOCKERFILE
  if [[ "${IMAGE##*/}" == *:* ]]; then IMAGE="$IMAGE-testkey"; else IMAGE="$IMAGE:testkey"; fi
  docker build -q -t "$IMAGE" "$WORK/testkey" >/dev/null
  node "$ROOT/scripts/ha-kind-test-license.mjs" "$WORK/license.txt"
  ZERO_KIND_LICENSE_FILE="$WORK/license.txt"
  docker run --rm -e ZERO_LICENSE="$(cat "$ZERO_KIND_LICENSE_FILE")" "$IMAGE" license status | grep -q '^License: valid' \
    || fail "the test image does not accept the test license"
fi
kind load docker-image "$IMAGE" --name "$CLUSTER"
if [[ -n "${ZERO_KIND_UPGRADE_IMAGE:-}" ]]; then
  kind load docker-image "$ZERO_KIND_UPGRADE_IMAGE" --name "$CLUSTER"
fi
REPO="${IMAGE%:*}"; TAG="${IMAGE##*:}"
[[ "$REPO" != "$IMAGE" ]] || TAG=latest

# ---- in-cluster PostgreSQL --------------------------------------------------------------------------------------
log "Starting PostgreSQL 16 in the cluster"
kubectl create namespace "$NS"
DB_PASSWORD="$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')"
kubectl -n "$NS" create secret generic zero-postgres --from-literal=password="$DB_PASSWORD"
kubectl -n "$NS" apply -f - <<'EOF'
apiVersion: apps/v1
kind: Deployment
metadata: { name: postgres }
spec:
  replicas: 1
  selector: { matchLabels: { app: postgres } }
  template:
    metadata: { labels: { app: postgres } }
    spec:
      # Stays on the control plane, so draining a worker never takes the database down.
      nodeSelector: { node-role.kubernetes.io/control-plane: "" }
      tolerations: [{ key: node-role.kubernetes.io/control-plane, operator: Exists, effect: NoSchedule }]
      containers:
        - name: postgres
          image: postgres:16
          # The server refuses a database on another machine without TLS, so PostgreSQL serves TLS with the
          # image's self-signed certificate.
          args: ["-c", "ssl=on", "-c", "ssl_cert_file=/etc/ssl/certs/ssl-cert-snakeoil.pem", "-c", "ssl_key_file=/etc/ssl/private/ssl-cert-snakeoil.key"]
          env:
            - { name: POSTGRES_DB, value: zero }
            - name: POSTGRES_PASSWORD
              valueFrom: { secretKeyRef: { name: zero-postgres, key: password } }
          ports: [{ containerPort: 5432 }]
          readinessProbe:
            exec: { command: ["pg_isready", "-U", "postgres"] }
            periodSeconds: 2
---
apiVersion: v1
kind: Service
metadata: { name: postgres }
spec:
  selector: { app: postgres }
  ports: [{ port: 5432 }]
EOF
kubectl -n "$NS" rollout status deployment/postgres --timeout=180s

# ---- secrets the chart names ----------------------------------------------------------------------------------
ACCESS_TOKEN="$(head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')"
# TLS without certificate checks (libpq's sslmode=require; the pg driver treats a bare require as verify-full),
# because the certificate is self-signed. A real deployment uses verify-full with the provider's CA.
kubectl -n "$NS" create secret generic zero-secrets --from-literal=ZERO_ACCESS_TOKEN="$ACCESS_TOKEN" --from-literal=DO_NOT_TRACK=1
kubectl -n "$NS" create secret generic zero-db \
  --from-literal=database-url="postgres://postgres:${DB_PASSWORD}@postgres.${NS}.svc.cluster.local:5432/zero?sslmode=require&uselibpqcompat=true"
kubectl -n "$NS" create secret generic zero-license --from-file=license="$ZERO_KIND_LICENSE_FILE"

# ---- install --------------------------------------------------------------------------------------------------
# ci/ha-values.yaml is the HA shape (three replicas, hard anti-affinity, the PodDisruptionBudget). The overrides
# below fit it to kind: the local image, no ingress, small requests, and the pod network as the database CIDR.
HELM_ARGS=(
  --namespace "$NS"
  -f "$CHART/ci/ha-values.yaml"
  --set "image.repository=$REPO" --set "image.tag=$TAG" --set image.pullPolicy=Never
  --set ingress.enabled=false --set allowedHosts=localhost
  --set 'highAvailability.databaseCIDRs={10.244.0.0/16}'
  --set resources.requests.cpu=250m --set resources.requests.memory=512Mi --set resources.limits.memory=2Gi
  --set persistence.size=1Gi
)
log "Installing the chart with ci/ha-values.yaml"
helm install "$RELEASE" "$CHART" "${HELM_ARGS[@]}" --wait --timeout 15m
kubectl -n "$NS" rollout status "statefulset/$RELEASE" --timeout=15m
helm test "$RELEASE" --namespace "$NS" --timeout 5m

NODES="$(kubectl -n "$NS" get pods -l "app.kubernetes.io/instance=$RELEASE,app.kubernetes.io/name=zero" -o jsonpath='{range .items[*]}{.spec.nodeName}{"\n"}{end}' | sort -u | wc -l | tr -d ' ')"
[[ "$NODES" == 3 ]] || fail "the three replicas run on $NODES nodes, expected 3 (hard anti-affinity)"

# ---- prober ---------------------------------------------------------------------------------------------------
# The network policy admits the chart's smoke pod labels, so the prober carries them.
log "Starting the prober (GET /readyz through the Service twice a second)"
kubectl -n "$NS" apply -f - <<EOF
apiVersion: v1
kind: Pod
metadata:
  name: zero-prober
  labels: { app.kubernetes.io/instance: $RELEASE, app.kubernetes.io/component: smoke }
spec:
  nodeSelector: { node-role.kubernetes.io/control-plane: "" }
  tolerations: [{ key: node-role.kubernetes.io/control-plane, operator: Exists, effect: NoSchedule }]
  containers:
    - name: prober
      image: $IMAGE
      imagePullPolicy: Never
      command:
        - sh
        - -c
        - |
          ok=0; bad=0
          while true; do
            if curl -fsS -m 2 -o /dev/null -H 'Host: localhost' http://$RELEASE:80/readyz; then ok=\$((ok+1)); else bad=\$((bad+1)); echo "failed at \$(date -u +%T)"; fi
            echo "ok=\$ok failed=\$bad" > /tmp/counts
            sleep 0.5
          done
EOF
kubectl -n "$NS" wait --for=condition=Ready pod/zero-prober --timeout=120s
probe_counts() { kubectl -n "$NS" exec zero-prober -- cat /tmp/counts; }
sleep 5
probe_counts

# ---- PodDisruptionBudget --------------------------------------------------------------------------------------
log "Checking the PodDisruptionBudget"
PDB_MAX="$(kubectl -n "$NS" get pdb "$RELEASE" -o jsonpath='{.spec.maxUnavailable}')"
[[ "$PDB_MAX" == 1 ]] || fail "PodDisruptionBudget maxUnavailable is '$PDB_MAX', expected 1"
for _ in $(seq 1 30); do
  ALLOWED="$(kubectl -n "$NS" get pdb "$RELEASE" -o jsonpath='{.status.disruptionsAllowed}')"
  [[ "$ALLOWED" == 1 ]] && break
  sleep 2
done
[[ "$ALLOWED" == 1 ]] || fail "PodDisruptionBudget allows '$ALLOWED' disruptions with all replicas ready, expected 1"

# ---- rolling upgrade ------------------------------------------------------------------------------------------
log "Rolling upgrade"
UPGRADE_ARGS=(--set-string "podAnnotations.zero-kind/rollout=$(date +%s)")
if [[ -n "${ZERO_KIND_UPGRADE_IMAGE:-}" ]]; then
  UREPO="${ZERO_KIND_UPGRADE_IMAGE%:*}"; UTAG="${ZERO_KIND_UPGRADE_IMAGE##*:}"
  UPGRADE_ARGS+=(--set "image.repository=$UREPO" --set "image.tag=$UTAG")
fi
helm upgrade "$RELEASE" "$CHART" "${HELM_ARGS[@]}" "${UPGRADE_ARGS[@]}" --timeout 15m
kubectl -n "$NS" rollout status "statefulset/$RELEASE" --timeout=15m
probe_counts

# ---- node drain -----------------------------------------------------------------------------------------------
VICTIM_POD="$RELEASE-0"
VICTIM_NODE="$(kubectl -n "$NS" get pod "$VICTIM_POD" -o jsonpath='{.spec.nodeName}')"
log "Draining $VICTIM_NODE (runs $VICTIM_POD)"
kubectl drain "$VICTIM_NODE" --ignore-daemonsets --delete-emptydir-data --timeout=180s
# The replica's volume is local to the drained node and the others are on their own nodes, so it stays Pending
# until the node is back. Meanwhile the budget is used up: evicting a second replica must be refused.
for _ in $(seq 1 30); do
  ALLOWED="$(kubectl -n "$NS" get pdb "$RELEASE" -o jsonpath='{.status.disruptionsAllowed}')"
  [[ "$ALLOWED" == 0 ]] && break
  sleep 2
done
[[ "$ALLOWED" == 0 ]] || fail "with one replica down the budget still allows '$ALLOWED' disruptions"
SECOND_POD="$RELEASE-1"
cat >"$WORK/eviction.json" <<EOF
{"apiVersion":"policy/v1","kind":"Eviction","metadata":{"name":"$SECOND_POD","namespace":"$NS"}}
EOF
if kubectl create --raw "/api/v1/namespaces/$NS/pods/$SECOND_POD/eviction" -f "$WORK/eviction.json" >/dev/null 2>"$WORK/eviction.err"; then
  fail "the budget let a second replica be evicted while one was down"
fi
grep -q -i "disruption budget" "$WORK/eviction.err" || fail "the second eviction failed for another reason: $(cat "$WORK/eviction.err")"
echo "second eviction refused by the budget, as expected"
probe_counts

log "Uncordoning $VICTIM_NODE"
kubectl uncordon "$VICTIM_NODE"
kubectl -n "$NS" rollout status "statefulset/$RELEASE" --timeout=10m
kubectl -n "$NS" wait --for=condition=Ready "pod/$VICTIM_POD" --timeout=10m

# ---- result ---------------------------------------------------------------------------------------------------
sleep 3
COUNTS="$(probe_counts)"
echo "$COUNTS"
FAILED="${COUNTS##*failed=}"
[[ "$FAILED" -le "$MAX_FAILED" ]] || fail "$FAILED probe calls failed during the upgrade and the drain (allowed: $MAX_FAILED)"
log "Passed: install, PodDisruptionBudget, rolling upgrade and node drain with $FAILED failed probe calls"

# ---- database outage -------------------------------------------------------------------------------------------
# SIGSTOP from inside the container cannot stop PostgreSQL's PID 1, so freeze every postgres process from the node:
# connections hang instead of being refused, which is what a stalled or failing-over database looks like.
DB_NODE="$(kubectl -n "$NS" get pod -l app=postgres -o jsonpath='{.items[0].spec.nodeName}')"
PORT="$(kubectl -n "$NS" get pod "$RELEASE-0" -o jsonpath='{.spec.containers[0].ports[0].containerPort}')"
POD_IPS=()
while IFS= read -r ip; do [[ -n "$ip" ]] && POD_IPS+=("$ip"); done < <(kubectl -n "$NS" get pods -l "app.kubernetes.io/instance=$RELEASE,app.kubernetes.io/name=zero" -o jsonpath='{range .items[*]}{.status.podIP}{"\n"}{end}')
replica_codes() {
  local ip codes=""
  for ip in "${POD_IPS[@]}"; do
    codes+="$(kubectl -n "$NS" exec zero-prober -- curl -s -o /dev/null -w '%{http_code}' -m 3 -H 'Host: localhost' "http://$ip:$PORT/readyz" || true) "
  done
  echo "${codes% }"
}
wait_codes() { # wait_codes <code> <seconds>: every replica answers <code> within <seconds>
  local want="$1" deadline=$((SECONDS + $2)) codes="" code all
  while (( SECONDS < deadline )); do
    codes="$(replica_codes)"; all=1
    for code in $codes; do [[ "$code" == "$want" ]] || all=0; done
    if [[ $all == 1 ]]; then echo "replicas: $codes"; return 0; fi
    sleep 2
  done
  fail "replicas answered '$codes' on /readyz, expected $want from all"
}
restarts() { kubectl -n "$NS" get pods -l "app.kubernetes.io/instance=$RELEASE,app.kubernetes.io/name=zero" -o jsonpath='{range .items[*]}{.status.containerStatuses[0].restartCount}{" "}{end}'; }
RESTARTS_BEFORE="$(restarts)"
log "Freezing PostgreSQL on $DB_NODE"
# shellcheck disable=SC2016 # expanded on the node
docker exec "$DB_NODE" sh -c 'for p in $(pgrep postgres); do kill -STOP "$p"; done'
FROZEN_AT=$SECONDS
wait_codes 503 20
echo "all replicas unready $((SECONDS - FROZEN_AT))s after the freeze"
sleep 20
log "Thawing PostgreSQL"
# shellcheck disable=SC2016 # expanded on the node
docker exec "$DB_NODE" sh -c 'for p in $(pgrep postgres); do kill -CONT "$p"; done'
THAWED_AT=$SECONDS
wait_codes 200 60
echo "all replicas ready $((SECONDS - THAWED_AT))s after the thaw"
[[ "$RESTARTS_BEFORE" == "$(restarts)" ]] || fail "a replica restarted during the database outage ($RESTARTS_BEFORE -> $(restarts))"
log "Passed: every replica left and rejoined the Service with the database, with no restart"
