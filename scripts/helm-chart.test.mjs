import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const chart = join(dirname(fileURLToPath(import.meta.url)), "..", "deploy", "helm", "zero");
const inCi = Boolean(process.env.CI);
const hasHelm = spawnSync("helm", ["version", "--short"], { encoding: "utf8" }).status === 0;
const skip = hasHelm ? false : inCi ? false : "helm is not installed";

function template(...args) {
  return spawnSync("helm", ["template", "r", chart, ...args], { encoding: "utf8" });
}

test("helm is available when CI runs the smoke suite", () => {
  if (!inCi) return;
  assert.equal(hasHelm, true, "install helm in the static CI job (see main.yml)");
});

test("the chart lints", { skip }, () => {
  const lint = spawnSync("helm", ["lint", chart], { encoding: "utf8" });
  assert.equal(lint.status, 0, lint.stdout + lint.stderr);
});

test("OIDC team config, model endpoint and storage values reach the manifests", { skip }, () => {
  const out = template(
    "--set", "model.provider=bedrock",
    "--set", "model.name=global.anthropic.claude-sonnet-5-5",
    "--set", "model.awsRegion=eu-central-1",
    "--set", "model.baseUrl=https://vpce.example",
    "--set", "persistence.size=50Gi",
    "--set", "persistence.storageClassName=zero-gp3",
    "--set", "team.config.workspace.id=security",
    "--set", "team.config.oidc.issuer=https://identity.example.com",
    "--set", "team.config.oidc.clientId=client",
    "--set", "team.config.oidc.clientSecretEnv=ZERO_TEAM_OIDC_SECRET",
    "--set", "secrets.existingSecret=zero-secrets",
  );
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /ZERO_SELECTED_PROVIDER\n\s+value: "bedrock"/);
  assert.match(out.stdout, /ZERO_MODEL\n\s+value: "global\.anthropic\.claude-sonnet-5-5"/);
  assert.match(out.stdout, /BEDROCK_BASE_URL\n\s+value: "https:\/\/vpce\.example"/);
  assert.match(out.stdout, /AWS_REGION\n\s+value: "eu-central-1"/);
  assert.match(out.stdout, /storage: 50Gi/);
  assert.match(out.stdout, /storageClassName: "zero-gp3"/);
  assert.match(out.stdout, /ZERO_TEAM_CONFIG/);
  assert.match(out.stdout, /identity\.example\.com/);
  assert.match(out.stdout, /kind: ConfigMap/);
  assert.match(out.stdout, /helm\.sh\/hook: test/);
});

test("values.example.yaml templates cleanly", { skip }, () => {
  const example = join(chart, "values.example.yaml");
  const out = spawnSync("helm", ["template", "zero", chart, "-f", example], { encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /kind: Ingress/);
  assert.match(out.stdout, /DO_NOT_TRACK/);
  assert.match(out.stdout, /replicas: 1\n/);
});

test("the console is one replica with a retained volume and probes", { skip }, () => {
  const out = template();
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /kind: StatefulSet[\s\S]*replicas: 1\n/);
  assert.match(out.stdout, /whenDeleted: Retain/);
  assert.match(out.stdout, /readyz/);
  assert.match(out.stdout, /healthz/);
  assert.match(out.stdout, /kind: NetworkPolicy/);
  assert.match(out.stdout, /runAsNonRoot: true/);
  // The chart sets no telemetry switch: telemetry is on by default, like every install.
  assert.doesNotMatch(out.stdout, /DO_NOT_TRACK/);
});

test("DO_NOT_TRACK reaches the pod through extraEnv", { skip }, () => {
  const out = template("--set", "extraEnv[0].name=DO_NOT_TRACK", "--set-string", "extraEnv[0].value=1");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /name: DO_NOT_TRACK\n\s+value: "1"/);
});

test("the replica count cannot be raised without a shared database", { skip }, () => {
  const out = template("--set", "replicaCount=2");
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /replicaCount above 1 needs a shared database/);
  const one = template("--set", "replicaCount=1");
  assert.equal(one.status, 0, one.stderr);
  assert.match(one.stdout, /replicas: 1\n/);
});

test("an ingress needs a host, and the host becomes the allowed host and public URL", { skip }, () => {
  assert.notEqual(template("--set", "ingress.enabled=true", "--set", "ingress.tlsSecretName=x").status, 0);
  const plain = template("--set", "ingress.enabled=true", "--set", "ingress.host=0.example.test");
  assert.notEqual(plain.status, 0);
  assert.match(plain.stderr, /tlsSecretName/);
  const out = template("--set", "ingress.enabled=true", "--set", "ingress.host=0.example.test", "--set", "ingress.tlsSecretName=zero-tls");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /secretName: zero-tls/);
  const upstream = template("--set", "ingress.enabled=true", "--set", "ingress.host=0.example.test", "--set", "ingress.tlsTerminatedUpstream=true");
  assert.equal(upstream.status, 0, upstream.stderr);
  assert.match(out.stdout, /localhost,127\.0\.0\.1,0\.example\.test/);
  assert.match(out.stdout, /https:\/\/0\.example\.test/);
  assert.match(out.stdout, /kind: Ingress/);
});

test("Entra ID, a team config and an existing secret reach the pod without a key in the chart", { skip }, () => {
  const out = template(
    "--set", "model.provider=azure", "--set", "model.azureEntra=true",
    "--set", "team.config.workspace.id=ws", "--set", "secrets.existingSecret=zero-secrets",
  );
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /AZURE_OPENAI_AUTH\n\s+value: entra/);
  assert.match(out.stdout, /ZERO_TEAM_CONFIG/);
  assert.match(out.stdout, /name: zero-secrets/);
  assert.doesNotMatch(out.stdout, /kind: Secret/);
});

const haValues = [
  "--set", "highAvailability.enabled=true",
  "--set", "highAvailability.databaseSecret.name=zero-db",
  "--set", "highAvailability.licenseSecret.name=zero-license",
  "--set", "secrets.existingSecret=zero-secrets",
  "--set", "highAvailability.databaseCIDRs={10.0.0.0/24}",
];

test("high availability runs replicas on a shared database, with a budget, a drain delay and no secret in the chart", { skip }, () => {
  const out = template(...haValues);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /kind: StatefulSet[\s\S]*replicas: 2\n/);
  assert.match(out.stdout, /kind: PodDisruptionBudget[\s\S]*maxUnavailable: 1/);
  assert.match(out.stdout, /ZERO_HA_DATABASE_URL_FILE/);
  assert.match(out.stdout, /ZERO_LICENSE_FILE/);
  assert.match(out.stdout, /command: \["sleep", "10"\]/);
  assert.match(out.stdout, /port: 5432/);
  assert.match(out.stdout, /name: "zero-db"/);
  assert.doesNotMatch(out.stdout, /postgres(ql)?:\/\//);
  assert.doesNotMatch(out.stdout, /kind: Secret/);
});

test("without high availability the chart still renders one replica and no budget", { skip }, () => {
  const out = template();
  assert.match(out.stdout, /replicas: 1\n/);
  assert.doesNotMatch(out.stdout, /PodDisruptionBudget|ZERO_HA_DATABASE_URL_FILE|preStop/);
});

test("high availability refuses settings that would start replicas that cannot work together", { skip }, () => {
  const only = (drop) => haValues.filter((_, i, all) => !(all[i - 1] === "--set" && all[i].startsWith(drop)) && !(all[i] === "--set" && all[i + 1]?.startsWith(drop)));
  assert.match(template("--set", "highAvailability.enabled=true").stderr, /databaseSecret\.name/);
  assert.match(template(...only("highAvailability.licenseSecret")).stderr, /licenseSecret\.name/);
  assert.match(template(...only("secrets.existingSecret")).stderr, /shared sign-in/);
  assert.match(template(...only("highAvailability.databaseCIDRs")).stderr, /databaseCIDRs/);
  assert.match(template(...haValues, "--set", "terminationGracePeriodSeconds=35").stderr, /terminationGracePeriodSeconds/);
  assert.match(template(...haValues, "--set", "highAvailability.replicas=1").stderr, /replicas/);
});

test("with high availability, replicaCount sets the count and must be at least 2", { skip }, () => {
  const out = template(...haValues, "--set", "replicaCount=3");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /kind: StatefulSet[\s\S]*replicas: 3\n/);
  assert.match(template(...haValues, "--set", "replicaCount=1").stderr, /replicaCount must be at least 2/);
});

test("high availability spreads replicas, keeps one ready during a rollout and leaves migrations to the replicas", { skip }, () => {
  const out = template(...haValues);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /podManagementPolicy: OrderedReady/);
  assert.match(out.stdout, /updateStrategy:\n\s+type: RollingUpdate/);
  assert.match(out.stdout, /minReadySeconds: 10\n/);
  assert.match(out.stdout, /preferredDuringSchedulingIgnoredDuringExecution/);
  assert.match(out.stdout, /topologyKey: topology\.kubernetes\.io\/zone/);
  assert.doesNotMatch(out.stdout, /kind: Job/);
  const hard = template(...haValues, "--set", "highAvailability.antiAffinity=hard");
  assert.match(hard.stdout, /requiredDuringSchedulingIgnoredDuringExecution/);
  const none = template(...haValues, "--set", "highAvailability.antiAffinity=none");
  assert.doesNotMatch(none.stdout, /podAntiAffinity/);
  assert.notEqual(template(...haValues, "--set", "highAvailability.antiAffinity=sometimes").status, 0);
  const own = template(...haValues, "--set", "affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[0].key=pool",
    "--set", "affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[0].operator=Exists");
  assert.equal(own.status, 0, own.stderr);
  assert.doesNotMatch(own.stdout, /podAntiAffinity|topologySpreadConstraints/);
  assert.match(own.stdout, /nodeAffinity/);
});

test("the drain deadline reaches the server and the grace period must cover it", { skip }, () => {
  const out = template(...haValues, "--set", "shutdownTimeoutSeconds=60", "--set", "terminationGracePeriodSeconds=80");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /"--shutdown-timeout", "60"/);
  assert.match(template(...haValues, "--set", "shutdownTimeoutSeconds=60").stderr, /terminationGracePeriodSeconds/);
  assert.doesNotMatch(template().stdout, /--shutdown-timeout|minReadySeconds|podAntiAffinity/);
});

// CI values files (deploy/helm/zero/ci/*-values.yaml): each one must lint and render.
const ciValues = readdirSync(join(chart, "ci")).filter(name => name.endsWith("-values.yaml"));

test("the chart has CI values files, including high availability", () => {
  assert.ok(ciValues.includes("ha-values.yaml"), "deploy/helm/zero/ci/ha-values.yaml is missing");
});

for (const name of ciValues) {
  test(`ci/${name} lints and renders`, { skip }, () => {
    const file = join(chart, "ci", name);
    const lint = spawnSync("helm", ["lint", chart, "-f", file], { encoding: "utf8" });
    assert.equal(lint.status, 0, lint.stdout + lint.stderr);
    const out = spawnSync("helm", ["template", "zero", chart, "-f", file], { encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /kind: StatefulSet/);
    if (name === "ha-values.yaml") {
      assert.match(out.stdout, /replicas: 3\n/);
      assert.match(out.stdout, /kind: PodDisruptionBudget/);
      assert.match(out.stdout, /requiredDuringSchedulingIgnoredDuringExecution/);
      assert.match(out.stdout, /nginx\.ingress\.kubernetes\.io\/affinity: cookie/);
      assert.match(out.stdout, /ZERO_HA_DATABASE_URL_FILE/);
    }
  });
}
