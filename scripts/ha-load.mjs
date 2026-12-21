#!/usr/bin/env node
// Small load test for a console with several replicas. Opt-in, not part of CI. It runs autocannon through npx
// against a few read paths and prints requests per second, latency and the share of failed answers per path.
//
//   node scripts/ha-load.mjs --url http://127.0.0.1:8080 [--connections 20] [--seconds 20] [--cookie 'zero_session=…']
//     [--path /readyz --path /api/console/sessions] [--host localhost]
//
// Against the kind cluster from scripts/ha-kind.e2e.sh (run it with ZERO_KIND_KEEP=1):
//   kubectl -n zero port-forward svc/zero 8080:80 &
//   node scripts/ha-load.mjs --url http://127.0.0.1:8080
// A port-forward reaches one pod at a time; point --url at an ingress to spread the load over the replicas.
// Paths behind sign-in need --cookie (a session cookie, which every replica accepts) and, for the API, a
// control token: pass it with --header x-0-control-token=…
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    connections: { type: 'string', default: '20' },
    seconds: { type: 'string', default: '20' },
    path: { type: 'string', multiple: true },
    cookie: { type: 'string' },
    header: { type: 'string', multiple: true },
    host: { type: 'string', default: 'localhost' },
    'max-error-rate': { type: 'string', default: '0' },
  },
});
if (!values.url) {
  console.error('usage: node scripts/ha-load.mjs --url http://host:port [--connections 20] [--seconds 20] [--path /readyz] [--cookie c] [--header k=v]');
  process.exit(2);
}
const base = new URL(values.url);
const paths = values.path?.length ? values.path : ['/readyz', '/healthz'];
const headers = [`host=${values.host}`, ...(values.cookie ? [`cookie=${values.cookie}`] : []), ...(values.header ?? [])];
const maxErrorRate = Number(values['max-error-rate']);

let worst = 0;
const rows = [];
for (const path of paths) {
  const target = new URL(path, base).href;
  const args = ['--yes', 'autocannon@8', '--json', '-c', values.connections, '-d', values.seconds];
  for (const header of headers) args.push('-H', header);
  args.push(target);
  process.stderr.write(`load: ${target} with ${values.connections} connections for ${values.seconds}s\n`);
  const run = spawnSync('npx', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) {
    console.error(run.stderr || run.stdout);
    process.exit(1);
  }
  const result = JSON.parse(run.stdout);
  const total = result.requests.total || 0;
  const failed = (result.non2xx || 0) + (result.errors || 0) + (result.timeouts || 0);
  const errorRate = total ? failed / total : 1;
  worst = Math.max(worst, errorRate);
  rows.push({
    path,
    'req/s': Math.round(result.requests.average),
    'p50 ms': result.latency.p50,
    'p99 ms': result.latency.p99,
    requests: total,
    failed,
  });
}
console.table(rows);
if (worst > maxErrorRate) {
  console.error(`failed answers: ${(worst * 100).toFixed(2)}% on the worst path (allowed: ${(maxErrorRate * 100).toFixed(2)}%)`);
  process.exit(1);
}
