// Use an isolated project, real eval runner and prompt registry with a loopback model stub.
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { PromptStore } from '../packages/engine/dist/prompts/index.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { chromium } = createRequire(join(root, 'packages/engine/package.json'))('playwright');
const base = await mkdtemp(join(tmpdir(), 'zero-optimization-'));
const workspace = join(base, 'project');

const prompts = join(workspace, 'prompts');
let child, browser, page;
const template = "Greet {{who}} politely.";
const stub = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const { model, messages } = JSON.parse(body);
  const prompt = messages.at(-1).content;
  const content = model === "generator"
    ? JSON.stringify({ variants: ["Welcome {{who}}!", template] })
    : prompt.startsWith("Welcome") || (prompt.startsWith("Greet") && !prompt.includes("Alex")) ? "Hi" : "Good morning";
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ model, choices: [{ message: { role: "assistant", content } }] }));
});
try {
  await mkdir(prompts, { recursive: true });

  await writeFile(join(prompts, 'greet.yaml'), 'template: Hello {{who}}.\n');
  const registry = new PromptStore(prompts);
  const baseline = registry.setLabel('greet', 'current', 'staging').version;
  await writeFile(join(workspace, "evaluation.yaml"), `purpose: Test greetings
targets:
  - {name: greeter, kind: chat, endpointEnv: TEST_URL, modelEnv: GREET_MODEL}
judge: deterministic
generation: {mode: model, endpointEnv: TEST_URL, modelEnv: GEN_MODEL}
evals:
  prompts:
    - {id: original, ref: "greet:staging"}
  cases:
    - {id: formal, vars: {who: Alex}, assert: [{type: contains, value: "Good morning"}]}
    - {id: afternoon, vars: {who: Jo}, assert: [{type: contains, value: "Hi"}]}
    - {id: casual, vars: {who: Pat}, assert: [{type: contains, value: "Hi"}]}
`);
  await new Promise(done => stub.listen(0, "127.0.0.1", done));
  const env = { TEST_URL: "http://127.0.0.1:" + stub.address().port + "/v1", GREET_MODEL: "greet", GEN_MODEL: "generator", PATH: process.env.PATH, HOME: base, DO_NOT_TRACK: '1', ZERO_E2E_ENGINE_TOKEN: randomBytes(32).toString('hex') };
  child = spawn(process.execPath, [join(root, 'packages/cli/dist/index.js'), '--host', '127.0.0.1', '--port', '0', '--no-open', '--ready-json',
    '--db-path', join(base, 'engine.db'), '--asset-dir', join(root, 'packages/web/dist'), '--engine-token-env', 'ZERO_E2E_ENGINE_TOKEN', '--engine-workspace', workspace],
  { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', data => { output = (output + data).slice(-32000); });
  child.stderr.on('data', data => { output = (output + data).slice(-32000); });
  let origin;
  for (let i = 0; i < 600 && !origin; i++) {
    assert.equal(child.exitCode, null, output);
    const ready = /ZERO_DASHBOARD_READY (\{[^\n]+\})/.exec(output);
    if (ready) origin = JSON.parse(ready[1]).url;
    else await wait(50);
  }
  assert.ok(origin, output);
  browser = await chromium.launch();
  page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto(origin + '/optimization');
  await button('Auto-improve').click();
  const minimum = page.getByRole('dialog').getByRole('combobox', { name: 'Minimum target savings' });
  await minimum.click();
  await page.getByRole('option', { name: '20%', exact: true }).click();
  await button('Generate and run').click();
  await page.getByRole('link', { name: 'Compare variants' }).first().click({ timeout: 15000 });
  await page.getByText('1 regressed', { exact: true }).waitFor();
  assert.equal(new URL(page.url()).searchParams.get('savings'), '20');
  const summary = page.getByRole('region', { name: 'Auto-improve recommendation' });
  await summary.getByText('Insufficient evidence').waitFor();
  await summary.getByRole('combobox', { name: 'Minimum target savings' }).click();
  await page.getByRole('option', { name: 'No minimum', exact: true }).click();
  await summary.getByText(/Ready for review/).waitFor();
  await button('Review holdout').click();
  await page.getByText('1 improved', { exact: true }).waitFor();
  await page.getByText('0 regressed', { exact: true }).waitFor();
  await page.getByText(template, { exact: true }).waitFor();
  assert.equal(registry.resolve('greet:staging').version, baseline);
  await button('Save candidate').click();
  await button('Promote').click();
  assert.equal(registry.resolve('greet:staging').version, baseline);
  await button('Confirm promotion').click();
  await button('Roll back').click();
  assert.equal(registry.resolve('greet:staging').content.template, template);
  await button('Confirm rollback').click();
  await button('Promote').waitFor();
  assert.equal(registry.resolve('greet:staging').version, baseline);
  assert.equal(registry.resolve('greet').version, baseline);
  await page.getByRole('link', { name: 'View quality, latency and cost' }).click();
  const measures = page.getByRole('table', { name: 'Compare prompts and targets' });
  await measures.waitFor();
  assert.equal(await measures.getByRole('row').count(), 4);
  assert.ok((await measures.innerText()).includes('0/3 priced'));
  await page.getByRole('link', { name: 'Compare prompts' }).click();
  await page.getByText('1 regressed', { exact: true }).waitFor();
  console.log('Prompt generation, comparison, promotion, rollback and cost coverage passed');
} catch (error) {
  if (page) console.log((await page.locator('body').innerText()).slice(-1150));
  throw error;
} finally {
  stub.close();
  await browser?.close();
  if (child?.exitCode === null) {
    const exited = new Promise(done => child.once('exit', done));
    child.kill();
    await exited;
  }
  await rm(base, { recursive: true, force: true });
}
