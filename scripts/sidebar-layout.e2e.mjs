// The sidebar shows workspace destinations and recent conversations, even with configured profiles.
// Check the row layout with long titles and folder names, waiting conversations and missing folders.
// API lists are mocked. The engine serves the dashboard.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { chromium } = createRequire(join(root, 'packages/engine/package.json'))('playwright');
const base = await mkdtemp(join(tmpdir(), 'zero-sidebar-layout-'));
const home = join(base, 'home'), workspace = join(base, 'ws');
await mkdir(home, { recursive: true }); await mkdir(workspace, { recursive: true });
const wait = ms => new Promise(done => setTimeout(done, ms));
const env = { PATH: process.env.PATH, HOME: home, NO_COLOR: '1', ZERO_SKIP_UPDATE_CHECK: '1', ZERO_NO_DEPRECATION_WARNINGS: '1', ZERO_E2E_ENGINE_TOKEN: randomBytes(32).toString('hex') };
const agent = (id, name, patch = {}) => ({ id, name, mission: `Watch ${name}`, avatar: { color: '#7c5cff', initials: name.slice(0, 2).toUpperCase() }, role: 'security', skills: [], scope: { repos: [], targets: [], domains: [], outOfScope: [], production: false }, budget: { dailyUsd: 10, maxRunsPerDay: 20 }, notifications: { channels: ['in-app'], on: [], quiet: false }, memory: { enabled: true }, status: 'active', automationIds: [], homeMissionId: null, owner: 'me', version: 1, createdAt: '2026-11-10T00:00:00Z', updatedAt: new Date().toISOString(), ...patch });
const session = (id, title, workspacePath, status = 'ready') => ({ id, title, titleSource: 'user', target: '', status, messageCount: 4, workspacePath, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
const lastMonth = new Date(Date.now() - 30 * 86400_000).toISOString();
const sessions = [
  session('t1', 'A remarkably long conversation title that cannot possibly fit in the sidebar width', '/work/an-extremely-long-folder-name-for-a-project'),
  session('t2', 'Short', '/work/app'),
  session('t3', 'Needs an answer about the deploy key rotation schedule', '/work/app', 'waiting'),
  session('t4', 'No folder', undefined),
  { ...session('t5', 'Prior review', '/work/app'), createdAt: lastMonth, updatedAt: lastMonth },
];
let child, browser;
try {
  child = spawn(process.execPath, [join(root, 'packages/cli/dist/index.js'), '--host', '127.0.0.1', '--port', '0', '--no-open', '--ready-json',
    '--db-path', join(base, 'engine.db'), '--asset-dir', join(root, 'packages/web/dist'), '--engine-token-env', 'ZERO_E2E_ENGINE_TOKEN', '--engine-workspace', workspace],
  { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', data => { output = (output + data).slice(-32000); });
  child.stderr.on('data', data => { output = (output + data).slice(-32000); });
  let origin;
  for (let i = 0; i < 600 && !origin; i++) { const ready = /ZERO_DASHBOARD_READY (\{[^\n]+\})/.exec(output); if (ready) origin = JSON.parse(ready[1]).url; else await wait(50); }
  assert.ok(origin, `engine did not become ready: ${output}`);
  browser = await chromium.launch({ headless: true });
  for (const agents of [[], [agent('a1', 'Pen Tester'), agent('a2', 'Dependency Watch')]]) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    await page.route('**/api/console/sentinels', route => route.request().method() === 'GET' ? route.fulfill({ json: { sentinels: agents } }) : route.continue());
    await page.route('**/api/console/sessions', route => route.fulfill({ json: { sessions } }));
    await page.route('**/api/console/saved', route => route.fulfill({ json: { sessions: [] } }));
    await page.goto(origin, { waitUntil: 'load' });
    const nav = page.getByRole('navigation', { name: 'Command Center navigation' });
    const historyRows = nav.locator('#navigation-chat-history [data-sidebar-row][href*="/chats/"]');
    const link = name => nav.getByRole('link', { name, exact: true });
    const switcher = workspace => page.getByRole('button', { name: `Switch workspace: ${workspace}`, exact: true });
    const checkBrand = async workspace => {
      const trigger = switcher(workspace);
      const logo = await trigger.locator('[data-brand-mark="compact"]').boundingBox();
      const label = trigger.getByText(workspace, { exact: true });
      const name = await label.boundingBox();
      assert.ok(await label.evaluate(node => node.scrollWidth <= node.clientWidth), 'workspace label fits beside logo');
      assert.ok(logo && name && logo.x + logo.width <= name.x, 'brand sits before the workspace label');
      assert.equal(await nav.locator('footer [data-brand-mark]').count(), 0);
    };
    const switchWorkspace = async (from, to) => {
      await switcher(from).click();
      await page.getByRole('menuitem', { name: new RegExp(to) }).click();
      await switcher(to).waitFor();
    };
    await page.waitForURL(url => (url.pathname === '/chats' && url.searchParams.get('new') === '1') || /^\/chats\/[^/]+$/.test(url.pathname));
    await switcher('Code Security').waitFor();
    await checkBrand('Code Security');
    await historyRows.first().waitFor({ timeout: 15000 });
    assert.equal(await page.getByRole('dialog').count(), 0, 'release notes never interrupt startup');
    const releaseCard = nav.getByRole('region', { name: "What's new" });
    if (!agents.length && await releaseCard.isVisible()) {
      await releaseCard.getByRole('button', { name: /What’s new in/ }).click();
      const notes = page.getByRole('dialog');
      await notes.waitFor();
      assert.ok(await notes.locator('svg[viewBox="0 0 480 154"], img').first().isVisible());
      assert.equal(await notes.locator('details[open]').count(), 0);
      await notes.locator('summary').first().click();
      assert.equal(await notes.locator('details[open]').count(), 1);
      await notes.getByRole('button', { name: /Previous version/ }).click();
      assert.equal(await notes.locator('details[open]').count(), 0);
      await page.keyboard.press('Escape');
      await notes.waitFor({ state: 'hidden' });
    }
    assert.equal(await nav.locator('[aria-label="Sidebar list"]').count(), 0, 'no list mode switch');
    assert.equal(await nav.locator('#navigation-agents').count(), 0, 'profiles stay out of the sidebar');
    assert.equal(await nav.getByRole('heading', { name: /^(Agents|Profiles)$/ }).count(), 0);
    for (const profile of agents) assert.equal(await nav.getByText(profile.name, { exact: true }).count(), 0);
    const heading = nav.getByRole('heading', { level: 2, name: 'Recent', exact: true });
    const bounds = await heading.boundingBox();
    assert.ok(bounds?.width > 1 && bounds.height > 1, 'Recent heading is visible');
    const header = heading.locator('..');
    assert.equal(await header.getByRole('button').count(), 2);
    for (const name of ['Search conversations', 'Recent options']) {
      const button = header.getByRole('button', { name, exact: true });
      assert.ok(await button.locator('svg').isVisible(), `${name} icon is visible`);
    }
    for (const name of ['New chat', 'Repositories', 'Findings', 'Supply chain', 'Cryptography', 'Reports', 'Automations', 'Runs']) {
      assert.ok(await link(name).isVisible(), name);
    }
    assert.equal(await link('Evaluations').count(), 0);
    await link('Cryptography').click();
    await page.getByRole('button', { name: 'Open CBOM' }).waitFor();
    await page.locator('input[type=file][accept*="json"]').setInputFiles({
      name: 'test.cdx.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ bomFormat: 'CycloneDX', components: [
        { type: 'cryptographic-asset', name: 'Example certificate', cryptoProperties: { assetType: 'certificate' } },
      ] })),
    });
    const certificate = page.getByRole('cell', { name: 'Example certificate' });
    await certificate.waitFor();
    await switchWorkspace('Code Security', 'AI Evals');
    await switchWorkspace('AI Evals', 'Code Security');
    await certificate.waitFor();
    await page.getByRole('button', { name: 'Close file' }).click();
    assert.equal(await certificate.count(), 0);
    await link('Reports').click();
    await page.waitForURL(url => url.pathname === '/reports');
    await switchWorkspace('Code Security', 'AI Evals');
    await switchWorkspace('AI Evals', 'AI Security');
    await page.waitForURL(url => url.pathname === '/redteam/security');
    for (const name of ['Assessments', 'Red teaming', 'Model scans']) assert.ok(await link(name).isVisible(), name);
    assert.equal(await link('Evaluations').count(), 0);
    await link('Model scans').click();
    await page.waitForURL(url => url.pathname === '/redteam/models');
    await switchWorkspace('AI Security', 'AI Evals');
    await link('Prompt optimization').click();
    await page.getByRole('heading', { name: 'Prompt optimization', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Auto-improve' }).click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await switchWorkspace('AI Evals', 'AI Security');
    await page.waitForURL(url => url.pathname === '/redteam/models');
    await switchWorkspace('AI Security', 'AI Evals');
    await page.waitForURL(url => url.pathname === '/optimization');
    await link('Evaluations').click();
    for (const name of ['Evaluations', 'Prompt optimization', 'Datasets', 'Reports']) {
      assert.ok(await link(name).isVisible(), name);
    }
    assert.equal(await link('Repositories').count(), 0);
    assert.equal(await link('New chat').count(), 0);
    assert.equal(await nav.getByRole('button', { name: 'Search conversations' }).count(), 0);
    await page.getByRole('link', { name: 'New evaluation', exact: true }).waitFor();
    assert.equal(await historyRows.count(), 0, 'legacy conversations belong to Code Security');
    const tools = nav.getByRole('group', { name: 'Evaluation tools' });
    const toggleTools = nav.getByRole('button', { name: 'Evaluation tools' });
    assert.equal(await toggleTools.getAttribute('aria-expanded'), 'true');
    assert.equal(await tools.getByRole('link').count(), 3);
    await toggleTools.click();
    assert.equal(await tools.count(), 0);
    await link('Evaluations').click();
    assert.ok(await tools.getByRole('link', { name: 'Production traces' }).isVisible());
    for (const name of ['Prompt files', 'Prompt library', 'Datasets']) {
      await link(name).click();
      await page.getByRole('heading', { name, exact: true }).waitFor({ timeout: 8000 });
      assert.equal(await link(name).getAttribute('aria-current'), 'page');
      assert.equal(await link('Evaluations').getAttribute('data-active'), null);
    }
    await link('Evaluations').click();
    await page.getByRole('heading', { name: 'Test your first prompt' }).waitFor();
    const cli = page.getByRole('button', { name: 'Run from the CLI' });
    assert.equal(await cli.getAttribute('aria-expanded'), 'false');
    await cli.click();
    await page.getByText('0 test --config evaluation.yaml', { exact: true }).waitFor();
    await page.getByRole('link', { name: 'Improve a prompt' }).click();
    await page.getByRole('heading', { name: 'Start with a baseline' }).waitFor();
    await cli.click();
    await page.getByText('0 improve --config evaluation.yaml --variants 2 --rounds 2', { exact: true }).waitFor();
    await page.getByRole('link', { name: 'Go to evaluations' }).click();
    assert.equal(await page.getByLabel('Changed verdicts only').count(), 0, 'sample stays out of project history');
    await page.getByRole('link', { name: 'View example' }).click();
    const changed = page.getByLabel('Changed verdicts only');
    await changed.check();
    const candidate = page.getByLabel('Candidate 2', { exact: true });
    await candidate.focus();
    await candidate.selectText();
    await page.keyboard.type('billing');
    assert.equal(await candidate.inputValue(), 'billing', 'filter keeps the case mounted throughout the edit');
    await candidate.fill('other');
    await candidate.blur();
    await candidate.waitFor({ state: 'hidden' });
    await changed.uncheck();
    await page.setViewportSize({ width: 390, height: 800 });
    const box = await candidate.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 390, 'candidate is visible without horizontal scrolling');
    await page.setViewportSize({ width: 1280, height: 720 });
    await link('Reports').click();
    await page.waitForURL(url => url.pathname === '/redteam/reports');
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.getByRole('button', { name: 'New conversation' }).count(), 0);
    await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
    await nav.getByRole('button', { name: /^Account:/ }).click();
    await page.getByRole('menuitem', { name: /^Settings/ }).click({ trial: true, timeout: 4000 });
    await page.keyboard.press('Escape');
    await checkBrand('AI Evals');
    assert.equal(await toggleTools.getAttribute('aria-expanded'), 'false');
    await toggleTools.click();
    await link('Prompt library').click();
    await page.waitForURL(url => url.pathname === '/redteam/prompts');
    await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
    assert.equal(await toggleTools.getAttribute('aria-expanded'), 'true');
    await link('Reports').click();
    await page.waitForURL(url => url.pathname === '/redteam/reports');
    await page.getByRole('button', { name: 'Open navigation', exact: true }).click();
    await switcher('AI Evals').locator('[data-brand-mark]').click();
    await page.getByRole('menuitem', { name: /Code Security/ }).click();
    await page.waitForURL(url => url.pathname === '/reports');
    await page.getByRole('button', { name: 'Open navigation', exact: true }).waitFor();
    await page.setViewportSize({ width: 1280, height: 720 });
    await historyRows.first().waitFor();
    await switchWorkspace('Code Security', 'AI Evals');
    await page.waitForURL(url => url.pathname === '/redteam/reports');
    await page.getByRole('link', { name: /^Evaluation Compare/ }).click();
    await page.getByRole('heading', { name: 'Example · Evaluation' }).waitFor();
    const back = page.getByRole('button', { name: 'All reports' });
    await back.click();
    const openSample = async (planned, status) => {
      await page.getByRole('button', { name: 'Open report', exact: true }).waitFor();
      await page.locator('[data-page-shell] input[type=file]').setInputFiles({
        name: 'sample.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({
          suite: 'private', planned, executed: 1, agents: [], cells: [], verdict: { pass: planned === 1 && status === 'pass' },
          runs: [{ kind: 'security', caseId: 'check', status }],
        })),
      });
      await page.getByLabel('Model or version').waitFor();
    };
    await openSample(2, 'pass');
    await page.getByText('Incomplete · 1 not recorded').waitFor();
    assert.ok(await page.getByText('Suite failed').isVisible());
    await back.click();
    for (const [name, status] of [['Agent v1', 'fail'], ['Agent v2', 'pass']]) {
      await openSample(1, status);
      await page.getByLabel('Model or version').fill(name);
      await page.getByRole('button', { name: 'Save summary' }).click();
      await page.getByText('Saved in this browser').waitFor();
    }
    await page.reload();
    await page.getByRole('link', { name: /^Agent v2/ }).click();
    await page.getByLabel('Compare with').selectOption({ label: 'Agent v1' });
    await page.getByText('Suite passed').waitFor();
    await nav.getByRole('link', { name: 'Agent v2 Report' }).waitFor({ timeout: 5000 });
    await page.getByText('Suite failed').waitFor();
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByText('Saved in this browser').waitFor();
    assert.equal(await page.getByText('Agent v2').count(), 0);
    await switchWorkspace('AI Evals', 'Code Security');
    await historyRows.first().waitFor();
    const workspaceToggle = nav.getByRole('button', { name: 'Workspace', exact: true });
    assert.equal(await workspaceToggle.getAttribute('aria-expanded'), 'false');
    const shortcuts = nav.getByRole('group', { name: 'Workspace shortcuts' }).getByRole('link');
    assert.deepEqual(await shortcuts.evaluateAll(links => links.map(link => link.getAttribute('aria-label'))),
      ['Skills', 'Extensions', 'Environments']);
    await workspaceToggle.click();
    const workspaceTools = nav.getByRole('group', { name: 'Workspace tools' });
    await workspaceTools.waitFor();
    const destinations = workspaceTools.getByRole('link');
    assert.deepEqual(await destinations.allTextContents(), ['Skills', 'Extensions', 'Environments']);
    for (const link of await destinations.all()) {
      assert.ok(await link.locator('svg').isVisible(), 'each workspace destination has an icon');
    }
    await workspaceToggle.click();
    await workspaceTools.waitFor({ state: 'hidden' });
    const rows = await historyRows.evaluateAll(links => links.map(row => {
      const r = row.getBoundingClientRect(), line2 = row.querySelector('[data-slot="thread-line2"]')?.getBoundingClientRect();
      const tile = row.querySelector('[data-slot="thread-folder-tile"]')?.getBoundingClientRect();
      const computer = row.querySelector('[data-slot="thread-computer"]');
      const c = computer?.getBoundingClientRect();
      const age = row.querySelector('span.tabular-nums')?.getBoundingClientRect();
      return { title: row.getAttribute('title'), left: r.left, right: r.right, line2Left: line2?.left, tileLeft: tile?.left, computerRight: c?.right, computerClipped: computer ? computer.scrollWidth > computer.clientWidth : null, computerLeft: c?.left, ageRight: age?.right, h: line2 ? undefined : null, accent: !!row.querySelector('.text-primary-ink') };
    }));
    assert.equal(rows.length, 4);
    for (const row of rows) {
      assert.ok(Math.abs(row.line2Left - row.left - 8) < 1, `line 2 starts at the row's 8px padding edge: ${JSON.stringify(row)}`);
      if (row.tileLeft != null) assert.ok(Math.abs(row.tileLeft - row.line2Left) < 1, `folder tile sits at the left of line 2: ${JSON.stringify(row)}`);
      if (row.computerRight != null) {
        assert.ok(row.computerRight <= row.right - 8 + 0.5, `computer group inside the row padding: ${JSON.stringify(row)}`);
        assert.equal(row.computerClipped, false, `computer group is not clipped: ${JSON.stringify(row)}`);
        if (row.tileLeft != null) assert.ok(row.computerLeft > row.line2Left, 'computer group is right of line 2 start');
        else assert.ok(Math.abs(row.computerLeft - row.line2Left) < 1, `without a folder the computer group is at the left: ${JSON.stringify(row)}`);
      }
    }
    const waiting = rows.find(row => row.title.startsWith('Needs an answer'));
    assert.ok(waiting.accent && waiting.tileLeft != null && waiting.computerRight == null, 'a waiting conversation shows the accent line with the folder tile');
    assert.equal(rows.find(row => row.title === 'No folder').tileLeft, undefined, 'no folder, no tile');
    const olderConversations = nav.getByRole('group', { name: 'Older conversations' });
    await olderConversations.getByRole('button').click();
    assert.ok(await olderConversations.getByText('Prior review', { exact: true }).isVisible());
    await nav.getByRole('link', { name: 'Runs', exact: true }).click();
    await page.getByRole('heading', { name: 'Runs', exact: true }).waitFor({ timeout: 8000 });
    await nav.getByRole('link', { name: 'Automations', exact: true }).click();
    if (agents.length) {
      await page.getByRole('button', { name: 'New automation', exact: true }).click({ timeout: 8000 });
      await page.getByRole('dialog').getByLabel('Profile', { exact: true }).waitFor({ timeout: 5000 });
    } else {
      await page.getByRole('button', { name: 'Create profile', exact: true }).click({ timeout: 8000 });
      await page.getByRole('dialog', { name: 'New profile' }).waitFor({ timeout: 5000 });
    }
    const runs = ['Routing check', 'Baseline'].map((description, i) => ({
      id: 'run-' + i, kind: 'eval', description, createdAt: '2026-11-0' + (2-i) + 'T09:00:00Z',
      targets: ['model-' + i], configFile: 'routing.yaml', configHash: 'test', total: 10,
      pass: 8+i, fail: 2-i, rate: (2-i)/10, inconclusive: 0, team: 'Support',
    }));
    await page.route('**/api/redteam/runs*', route => route.fulfill({ json: {
      runs, skipped: [], truncated: false, dir: '.', configPath: '', configExists: false,
    } }));
    await page.setViewportSize({ width: 2294, height: 1261 });
    await page.goto(new URL('/redteam', origin).href);
    const run = page.getByRole('link', { name: /Routing check/ });
    await run.waitFor();
    assert.ok((await run.boundingBox()).width < 900, 'runs stay readable on wide displays');
    await page.setViewportSize({ width: 390, height: 844 });
    const score = await run.getByText('2 failed (20% fail rate)').boundingBox();
    assert.ok(score && score.x >= 0 && score.x + score.width <= 390);
    await page.getByRole('searchbox', { name: 'Search runs' }).fill('missing');
    await page.getByRole('button', { name: 'Clear filters' }).click();
    await run.waitFor();
    await page.route('**/api/redteam/runs/run-0', route => route.fulfill({ json: {
      ...runs[0], rows: [], coverage: [], warnings: [],
    } }));
    await run.click();
    const details = page.getByRole('button', { name: 'Run details' });
    await details.waitFor({ timeout: 8000 });
    assert.equal(await details.getAttribute('aria-expanded'), 'false');
    await details.click();
    await page.getByText(/routing.yaml/).first().waitFor({ timeout: 5000 });
    await details.click();
    assert.equal(await details.getAttribute('aria-expanded'), 'false');
    const matrix = page.getByRole('search').filter({ has: page.getByRole('searchbox', { name: 'Search tests' }) });
    assert.ok(await matrix.evaluate(el => el.scrollWidth <= el.clientWidth), 'matrix controls fit on a phone');
    await page.goto(new URL('/redteam/models', origin).href);
    const form = page.getByRole('form', { name: 'Scan models' });
    const scan = form.getByRole('button', { name: 'Scan', exact: true });
    await scan.waitFor();
    assert.ok(await scan.isDisabled());
    await form.getByRole('textbox', { name: 'File or folder in this project' }).fill('models/');
    assert.ok(await scan.isEnabled());
    const options = form.getByRole('button', { name: /Scan options/ });
    assert.equal(await options.getAttribute('aria-expanded'), 'false');
    await options.click();
    await form.getByRole('switch', { name: 'Weight statistics' }).click();
    await options.click();
    assert.match(await options.textContent(), /Custom/);
    assert.ok(await form.evaluate(el => el.scrollWidth <= el.clientWidth));
    await context.close();
  }
  console.log('sidebar layout ok');
} finally {
  await browser?.close();
  child?.kill();
}
