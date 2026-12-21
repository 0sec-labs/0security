// Server mode across replicas: a failure test that needs no cluster (issue #1426, phase 7).
//
// Starts two `0security --server-mode` replicas from source on this machine, each with its own HOME and volume,
// both on one throwaway PostgreSQL database. Signs in on one, creates a SCIM token there, then kills the replica that
// holds the scheduler role with SIGKILL. Asserts that the other replica:
//   - stays ready (/readyz 200),
//   - still accepts the session cookie made on the killed replica, and a new sign-in,
//   - still serves the shared stores (the SCIM token, the audit event, the team account),
//   - takes over the scheduler role within the election interval.
// Then restarts the killed replica on its volume and checks it rejoins as a follower. Last, cuts both replicas off
// from the database: /readyz turns 503, /healthz stays 200, sign-in fails, and both recover on their own when it is back.
// A replica whose build is older than the database schema refuses to start while the others keep serving.
// Threads: a request for a Thread another replica owns answers 421 when that replica has no address; two more replicas
// with ZERO_HA_REPLICA_URL (one port on two loopback addresses, as pods share one port) forward to each other, and after
// the owner is killed with SIGKILL the other takes the Thread over once its lease lapses.
//
// Skipped unless ZERO_TEST_POSTGRES_URL names a PostgreSQL server (a database you may create databases on). The script
// creates its own database, drops it at the end and never touches another one.
// The license is a throwaway one signed here. The child trusts its key through a loader hook in this run's own temp
// folder (the same way as packages/cli/src/web/__fixtures__/test-license.ts); no environment variable adds a key.
//
// Needs the engine and enterprise builds (pnpm build).
// Run: ZERO_TEST_POSTGRES_URL=postgres://postgres@127.0.0.1:5432/postgres pnpm test:ha-failover
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, scrypt as scryptCb, sign } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const POSTGRES_URL = process.env.ZERO_TEST_POSTGRES_URL;
if (!POSTGRES_URL) {
  console.log('ha-failover: skipped (set ZERO_TEST_POSTGRES_URL to a PostgreSQL server to run it)');
  process.exit(0);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const cliDir = join(root, 'packages/cli');
const entry = join(cliDir, 'src/index.ts');
const enterpriseEntry = join(root, 'enterprise/dist/index.js');
// The CLI runs from source; the engine and enterprise packages resolve to their builds.
for (const built of [enterpriseEntry, join(root, 'packages/engine/dist/index.js')]) {
  if (!existsSync(built)) { console.error(`ha-failover: ${built} is missing. Run pnpm build first.`); process.exit(1); }
}
const { Client } = createRequire(join(root, 'enterprise/package.json'))('pg');
const scrypt = promisify(scryptCb);
const wait = ms => new Promise(done => setTimeout(done, ms));
const PASSWORD = 'ha-failover-password';
// The scheduler election runs every 5 seconds; a killed leader's lock is released when its connection closes.
const TAKEOVER_MS = 20_000;
const started = Date.now();
const step = text => console.log(`ha-failover: ${text} (${((Date.now() - started) / 1000).toFixed(1)}s)`);

// ---- throwaway database ----
const dbName = `zero_ha_failover_${randomBytes(4).toString('hex')}`;
const adminUrl = new URL(POSTGRES_URL);
const replicaUrl = new URL(POSTGRES_URL);
replicaUrl.pathname = `/${dbName}`;
async function admin(sql) {
  const client = new Client({ connectionString: adminUrl.href });
  await client.connect();
  try { return await client.query(sql); } finally { await client.end(); }
}

// ---- throwaway license, trusted only through a loader hook in this run's temp folder ----
function makeLicense(features) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const kid = `ha-failover-${randomBytes(3).toString('hex')}`;
  const iso = ms => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
  const payload = Buffer.from(JSON.stringify({ v: 1, id: 'lic_test', customer: 'test', seats: 10, features, issuedAt: iso(Date.now() - 86_400_000), expires: iso(Date.now() + 30 * 86_400_000), kid }));
  return {
    token: `${payload.toString('base64url')}.${sign(null, payload, privateKey).toString('base64url')}`,
    publicKeys: { [kid]: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') },
  };
}
async function writeLicenseShim(dir, publicKeys) {
  await mkdir(dir, { recursive: true });
  const real = JSON.stringify(pathToFileURL(enterpriseEntry).href);
  const shim = join(dir, 'enterprise-shim.mjs');
  const hooks = join(dir, 'enterprise-hooks.mjs');
  const register = join(dir, 'enterprise-register.mjs');
  await writeFile(shim, `import * as real from ${real};
const extra = ${JSON.stringify(publicKeys)};
const merged = () => ({ ...real.PRODUCTION_PUBLIC_KEYS, ...extra });
export * from ${real};
export const hasFeature = (name, env, now, keys) => real.hasFeature(name, env, now, keys ?? merged());
export const featureMode = (name, env, now, keys) => real.featureMode(name, env, now, keys ?? merged());
export const requireFeature = (name, env, now, keys) => real.requireFeature(name, env, now, keys ?? merged());
export const licenseStatus = (env, now, keys) => real.licenseStatus(env, now, keys ?? merged());
export const loadLicense = (env, now, keys) => real.loadLicense(env, now, keys ?? merged());
export const teamSeats = (env, now, keys) => real.teamSeats(env, now, keys ?? merged());
`);
  await writeFile(hooks, `export async function resolve(specifier, context, next) {
  if (specifier === "@0/enterprise") return { url: ${JSON.stringify(pathToFileURL(shim).href)}, shortCircuit: true };
  return next(specifier, context);
}
`);
  await writeFile(register, `import { register } from "node:module";\nregister(${JSON.stringify(pathToFileURL(hooks).href)});\n`);
  return ['--import', pathToFileURL(register).href];
}

function freePort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => done(port)); });
  });
}

function call(port, path, { method = 'GET', headers = {}, body, host = '127.0.0.1' } = {}) {
  return new Promise((done, fail) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = request({ host, port, path, method, timeout: 15_000, headers: { Host: `localhost:${port}`, Origin: `http://localhost:${port}`, ...(payload ? { 'Content-Type': 'application/json' } : {}), ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
        done({ status: res.statusCode ?? 0, text, json, headers: res.headers });
      });
    });
    req.on('timeout', () => req.destroy(new Error(`timeout: ${method} ${path}`)));
    req.on('error', fail);
    req.end(payload);
  });
}

const base = await mkdtemp(join(tmpdir(), 'zero-ha-failover-'));
const replicas = [];
let failed = false;

/** One replica: its own HOME (the per-replica volume), the shared database, the same team config and license. */
async function startReplica(name, { home, port, shim, license, teamConfig, assets, host = '127.0.0.1', selfUrl }) {
  await mkdir(home, { recursive: true });
  let output = '';
  const child = spawn(process.execPath, ['--import', 'tsx', ...shim, entry, 'web', '--port', String(port), '--host', host, '--server-mode', '--asset-dir', assets, '--no-open', '--team-config', teamConfig], {
    cwd: cliDir,
    env: {
      PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR ?? tmpdir(), DO_NOT_TRACK: '1', ZERO_0VERSE_MCP: '0',
      ZERO_ALLOWED_HOSTS: 'localhost', ZERO_LICENSE: license, ZERO_HA_DATABASE_URL: replicaUrl.href,
      // Where the other replicas forward requests for Threads this one owns.
      ...(selfUrl ? { ZERO_HA_REPLICA_URL: selfUrl } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', chunk => { output += String(chunk); if (process.env.E2E_TRACE) process.stdout.write(`[${name}] ${chunk}`); });
  child.stderr.on('data', chunk => { output += String(chunk); if (process.env.E2E_TRACE) process.stderr.write(`[${name}] ${chunk}`); });
  const replica = { name, port, host, child, home, log: () => output, leads: () => /this replica leads/.test(lastRoleLine(output)), id: () => /Shared Threads: replica (replica-[0-9a-f-]+)/.exec(output)?.[1] };
  replicas.push(replica);
  const deadline = Date.now() + 120_000;
  while (!output.includes('ZERO_DASHBOARD_READY')) {
    if (child.exitCode !== null) throw new Error(`${name} exited early:\n${output}`);
    if (Date.now() > deadline) throw new Error(`${name} did not start in time:\n${output}`);
    await wait(100);
  }
  return replica;
}

/** The newest line that names the scheduler role: the start line, or a later change. */
function lastRoleLine(output) {
  const lines = output.split('\n').filter(line => /this replica leads|another replica leads/.test(line));
  return lines.at(-1) ?? '';
}

async function signIn(replica) {
  const login = await call(replica.port, '/_access/login', { method: 'POST', body: { userId: 'owner', password: PASSWORD }, host: replica.host });
  assert.equal(login.status, 200, `${replica.name}: sign-in failed: ${login.status} ${login.text}`);
  return String(login.headers['set-cookie']).split(';')[0];
}

/** The control token is per replica; the session cookie is shared. */
async function asOwner(replica, cookie) {
  const page = await call(replica.port, '/chats', { headers: { Cookie: cookie }, host: replica.host });
  assert.equal(page.status, 200, `${replica.name}: the session cookie was not accepted (${page.status})`);
  const control = /name="0-control-token" content="([^"]+)"/.exec(page.text)?.[1];
  assert.ok(control, `${replica.name}: no control token in the page`);
  return (path, init = {}) => call(replica.port, path, { ...init, host: replica.host, headers: { Cookie: cookie, 'x-0-control-token': control } });
}

async function until(what, check, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await wait(250);
  }
}

async function stopAll() {
  await Promise.all(replicas.map(replica => new Promise(done => {
    if (replica.child.exitCode !== null || replica.child.signalCode !== null) { done(); return; }
    replica.child.once('exit', () => done());
    replica.child.kill('SIGTERM');
    setTimeout(() => { replica.child.kill('SIGKILL'); }, 15_000).unref();
  })));
}

try {
  await admin(`CREATE DATABASE ${dbName}`);
  step(`created database ${dbName}`);
  const { token, publicKeys } = makeLicense(['ha', 'rbac', 'scim']);
  const shim = await writeLicenseShim(join(base, 'shim'), publicKeys);
  const assets = join(base, 'assets');
  await mkdir(assets, { recursive: true });
  await writeFile(join(assets, 'index.html'), '<!doctype html><html><head><title>ha</title></head><body>app</body></html>');
  const teamConfig = join(base, 'team.json');
  const salt = randomBytes(16);
  const hash = `scrypt$${salt.toString('hex')}$${(await scrypt(PASSWORD, salt, 64)).toString('hex')}`;
  await writeFile(teamConfig, JSON.stringify({ workspace: { id: 'ha-failover', name: 'HA failover' }, users: [{ id: 'owner', name: 'Owner', role: 'owner', passwordHash: hash }] }), { mode: 0o600 });
  const common = { shim, license: token, teamConfig, assets };

  // Start one at a time, as a StatefulSet does: the first one migrates and takes the scheduler role.
  const homes = { a: join(base, 'replica-a'), b: join(base, 'replica-b') };
  const ports = { a: await freePort(), b: await freePort() };
  const a = await startReplica('a', { ...common, home: homes.a, port: ports.a });
  const b = await startReplica('b', { ...common, home: homes.b, port: ports.b });
  step('both replicas are up');
  for (const replica of [a, b]) assert.equal((await call(replica.port, '/readyz')).status, 200, `${replica.name} is not ready`);
  await until('exactly one replica leads', () => a.leads() !== b.leads(), TAKEOVER_MS);
  const leader = a.leads() ? a : b;
  const follower = leader === a ? b : a;
  step(`replica ${leader.name} leads`);

  // Sign in on the leader and write to shared stores there.
  const cookie = await signIn(leader);
  const onLeader = await asOwner(leader, cookie);
  const made = await onLeader('/api/team/scim-tokens', { method: 'POST', body: { name: 'ha-failover-idp' } });
  assert.equal(made.status, 201, `SCIM token: ${made.status} ${made.text}`);
  const tokenId = made.json.token && (await onLeader('/api/team/scim-tokens')).json.tokens.find(entry => entry.name === 'ha-failover-idp')?.id;
  assert.ok(tokenId, 'the new SCIM token is not listed on the replica that made it');

  // Kill the leader without a drain: no SIGTERM, no preStop, no resignation.
  leader.child.kill('SIGKILL');
  await new Promise(done => leader.child.once('exit', done));
  step(`killed replica ${leader.name} with SIGKILL`);

  // The survivor keeps serving: readiness, the old session, a new sign-in and the shared stores.
  assert.equal((await call(follower.port, '/readyz')).status, 200, 'the surviving replica is not ready');
  const onFollower = await asOwner(follower, cookie);
  const freshCookie = await signIn(follower);
  assert.notEqual(freshCookie, cookie);
  const tokens = await onFollower('/api/team/scim-tokens');
  assert.equal(tokens.status, 200, tokens.text);
  assert.ok(tokens.json.tokens.some(entry => entry.id === tokenId), 'the SCIM token made on the killed replica is missing');
  const users = await onFollower('/api/team/users');
  assert.equal(users.status, 200, users.text);
  assert.ok(users.json.users.some(user => user.userId === 'owner'), 'the team account is missing');
  const audit = await onFollower('/api/console/audit-log?q=scim');
  assert.equal(audit.status, 200, audit.text);
  assert.ok(audit.json.events.length > 0, 'the audit event written on the killed replica is missing');
  step('the survivor serves sign-in, sessions and the shared stores');

  await until('the survivor takes the scheduler role', () => follower.leads(), TAKEOVER_MS);
  step(`replica ${follower.name} took over the scheduler role`);

  // The killed replica comes back on its own volume and joins as a follower.
  const back = await startReplica(`${leader.name}-restarted`, { ...common, home: homes[leader.name], port: ports[leader.name] });
  assert.equal((await call(back.port, '/readyz')).status, 200, 'the restarted replica is not ready');
  assert.match(lastRoleLine(back.log()), /another replica leads/);
  await asOwner(back, cookie);
  assert.ok(follower.leads(), 'the scheduler role moved back to the restarted replica');
  step('the restarted replica rejoined as a follower and accepts the session');

  // Database outage: refuse every new connection to the test database and end the open ones. Both replicas
  // must report unready but stay alive, and recover on their own once the database accepts connections again.
  const live = [follower, back];
  await admin(`ALTER DATABASE ${dbName} ALLOW_CONNECTIONS false`);
  await admin(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${dbName}' AND pid <> pg_backend_pid()`);
  step('cut the replicas off from the database');
  await until('both replicas answer 503 on /readyz', async () => (await Promise.all(live.map(r => call(r.port, '/readyz')))).every(r => r.status === 503), 30_000);
  for (const replica of live) {
    assert.equal((await call(replica.port, '/healthz')).status, 200, `${replica.name}: /healthz must stay 200 during a database outage`);
    assert.equal(replica.child.exitCode, null, `${replica.name} exited during the database outage`);
  }
  const refused = await call(follower.port, '/_access/login', { method: 'POST', body: { userId: 'owner', password: PASSWORD } });
  assert.equal(refused.status, 503, `sign-in without the database must answer 503, got ${refused.status}: ${refused.text}`);
  assert.ok(!refused.text.includes(dbName), 'the 503 must not carry the database error text');
  const signedIn = await call(follower.port, '/chats', { headers: { Cookie: cookie } });
  assert.equal(signedIn.status, 503, `a signed-in request without the database must answer 503, got ${signedIn.status}: ${signedIn.text}`);
  assert.ok(!signedIn.text.includes(dbName), 'the 503 must not carry the database error text');
  step('both replicas are unready and alive while the database is down');
  await admin(`ALTER DATABASE ${dbName} ALLOW_CONNECTIONS true`);
  await until('both replicas are ready again', async () => (await Promise.all(live.map(r => call(r.port, '/readyz')))).every(r => r.status === 200), 60_000);
  for (const replica of live) await signIn(replica);
  for (const replica of live) await asOwner(replica, cookie);
  await until('one replica leads again', () => follower.leads() !== back.leads(), TAKEOVER_MS);
  step('both replicas recovered: ready, sign-in and the old session work, one leads');

  // Rolling upgrade guard: a replica refuses to start on a database migrated by a newer build.
  const schema = new Client({ connectionString: replicaUrl.href });
  await schema.connect();
  try {
    const newest = Number((await schema.query('SELECT MAX(version) AS v FROM zero_schema_migrations')).rows[0].v);
    await schema.query('INSERT INTO zero_schema_migrations (version, name) VALUES ($1, $2)', [newest + 1, 'from a newer build']);
    const refusedStart = await startReplica('old-build', { ...common, home: join(base, 'replica-old'), port: await freePort() }).then(() => null, error => error);
    assert.ok(refusedStart, 'a replica started on a database newer than its build');
    assert.match(refusedStart.message, /newer than this build/);
    for (const replica of live) assert.equal((await call(replica.port, '/readyz')).status, 200, `${replica.name}: running replicas must keep serving`);
    await schema.query('DELETE FROM zero_schema_migrations WHERE version = $1', [newest + 1]);
  } finally { await schema.end(); }
  step('a replica refuses a database newer than its build; the running ones keep serving');

  // Threads across processes. Without ZERO_HA_REPLICA_URL a request for another replica's live Thread answers 421
  // with the owner's id; the console then retries or reaches the owner through the sticky cookie.
  const onBack = await asOwner(back, cookie);
  const onFollowerAgain = await asOwner(follower, cookie);
  const stuck = await onBack('/api/console/sessions', { method: 'POST', body: { title: 'Owned by the restarted replica' } });
  assert.equal(stuck.status, 201, `create a Thread: ${stuck.status} ${stuck.text}`);
  const stuckId = stuck.json.session.id;
  const misrouted = await onFollowerAgain(`/api/console/sessions/${stuckId}`);
  assert.equal(misrouted.status, 421, `a request for another replica's Thread without an address must answer 421, got ${misrouted.status}: ${misrouted.text}`);
  assert.equal(misrouted.json?.code, 'thread_owned_elsewhere');
  assert.equal(misrouted.json?.owner, back.id());
  assert.equal(misrouted.headers['x-0-ha-owner'], back.id());
  assert.ok(Number(misrouted.headers['retry-after']) > 0, 'a 421 carries Retry-After');
  // The list on the other replica shows it, marked with the replica that runs it.
  const listed = (await onFollowerAgain('/api/console/sessions')).json.sessions.find(row => row.id === stuckId);
  assert.equal(listed?.replica, back.id(), 'the Thread list does not show the other replica\'s live Thread');
  step('a request for a Thread on a replica with no address answers 421 and names the owner');

  // Two replicas that advertise an address forward to each other. They share one port, as pods do, on two loopback
  // addresses: 127.0.0.2 on Linux (all of 127/8 is loopback there), ::1 elsewhere (macOS has only 127.0.0.1).
  const sharedPort = await freePort();
  const otherHost = process.platform === 'linux' ? '127.0.0.2' : '::1';
  const c = await startReplica('c', { ...common, home: join(base, 'replica-c'), port: sharedPort, host: '127.0.0.1', selfUrl: `http://127.0.0.1:${sharedPort}` });
  const d = await startReplica('d', { ...common, home: join(base, 'replica-d'), port: sharedPort, host: otherHost, selfUrl: `http://${otherHost.includes(':') ? `[${otherHost}]` : otherHost}:${sharedPort}` });
  const onC = await asOwner(c, cookie);
  const onD = await asOwner(d, cookie);
  const made2 = await onC('/api/console/sessions', { method: 'POST', body: { title: 'Forwarded Thread' } });
  assert.equal(made2.status, 201, `create a Thread on c: ${made2.status} ${made2.text}`);
  const threadId = made2.json.session.id;
  // A save writes the transcript to the shared database, so another replica can take the Thread over later.
  const saved = await onC(`/api/console/sessions/${threadId}/save`, { method: 'POST', body: {} });
  assert.equal(saved.status, 200, `save the Thread on c: ${saved.status} ${saved.text}`);
  const forwarded = await onD(`/api/console/sessions/${threadId}`);
  assert.equal(forwarded.status, 200, `d must forward the request to c, got ${forwarded.status}: ${forwarded.text}`);
  assert.equal(forwarded.headers['x-0-ha-owner'], c.id(), 'the forwarded answer names the owner');
  assert.equal(forwarded.json?.snapshot?.session?.id, threadId);
  assert.equal((await onD('/api/console/sessions')).json.sessions.find(row => row.id === threadId)?.replica, c.id());
  step('a request for a Thread on another replica is forwarded to the replica that owns it');

  // The owner dies without a drain. Its lease lapses (15 seconds) and the next request on d takes the Thread over.
  c.child.kill('SIGKILL');
  await new Promise(done => c.child.once('exit', done));
  step('killed replica c with SIGKILL');
  let taken;
  await until('d takes the Thread over', async () => {
    taken = await onD(`/api/console/sessions/${threadId}`);
    return taken.status === 200 && !taken.headers['x-0-ha-owner'];
  }, 40_000);
  assert.equal(taken.json?.snapshot?.session?.id, threadId, 'the Thread keeps its id after the takeover');
  const afterTakeover = (await onD('/api/console/sessions')).json.sessions.find(row => row.id === threadId);
  assert.ok(afterTakeover && afterTakeover.replica === undefined, 'after the takeover d lists the Thread as its own');
  step('the surviving replica took the Thread over after its owner was killed');
  console.log('ha-failover: ok');
} catch (error) {
  failed = true;
  console.error(`ha-failover: FAILED: ${error instanceof Error ? error.stack ?? error.message : error}`);
  for (const replica of replicas) console.error(`--- ${replica.name} output ---\n${replica.log().slice(-4000)}`);
} finally {
  await stopAll();
  await admin(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`).catch(error => console.error(`ha-failover: could not drop ${dbName}: ${error.message}`));
  await rm(base, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
