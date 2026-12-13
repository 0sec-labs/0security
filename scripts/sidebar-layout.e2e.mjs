// Threads share the sidebar with any existing sentinels, with New thread at the top and destinations in the footer.
// Check the row layout with long titles and folder names, waiting threads and missing folders.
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
  session('t1', 'A remarkably long thread title that cannot possibly fit in the sidebar width', '/work/an-extremely-long-folder-name-for-a-project'),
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
    await nav.locator('#navigation-chat-history [data-sidebar-row]').first().waitFor({ timeout: 15000 });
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
    const sentinelList = nav.locator('#navigation-agents');
    if (agents.length) await sentinelList.locator('[data-sidebar-row]').first().waitFor({ timeout: 15000 });
    assert.equal(await nav.locator('[aria-label="Sidebar list"]').count(), 0, 'no list mode switch');
    assert.equal(await sentinelList.locator('[data-sidebar-row]').count(), agents.length);
    assert.equal(await sentinelList.count(), agents.length ? 1 : 0);
    assert.equal(await nav.getByRole('button', { name: 'Create an agent' }).count(), 0);
    if (agents.length) {
      await nav.getByRole('button', { name: 'Search agents' }).click();
      const filter = nav.getByRole('textbox', { name: 'Search agents' });
      await filter.fill('Dependency');
      assert.equal(await sentinelList.locator('[data-sidebar-row]').count(), 1);
      await filter.fill('No sentinel by this name');
      assert.ok(await sentinelList.getByText('No matches').isVisible());
      await filter.press('Escape');
      assert.equal(await sentinelList.locator('[data-sidebar-row]').count(), agents.length);
    }
    for (const [title, singular] of [['Agents', 'agent'], ['Threads', 'thread']]) {
      const heading = nav.getByRole('heading', { level: 2, name: title, exact: true });
      if (!agents.length && title === 'Agents') {
        assert.equal(await heading.count(), 0, 'empty sentinel section is omitted');
        continue;
      }
      const bounds = await heading.boundingBox();
      assert.ok(bounds?.width > 1 && bounds.height > 1, `${title} heading is visible`);
      const header = heading.locator('..');
      assert.equal(await header.getByRole('button').count(), 3);
      for (const name of [`Search ${title.toLowerCase()}`, `New ${singular}`, `${title} options`]) {
        const button = header.getByRole('button', { name, exact: true });
        assert.ok(await button.locator('svg').isVisible(), `${name} icon is visible`);
      }
    }
    assert.ok(await nav.locator('header [aria-label="New thread"] svg').isVisible(), 'New thread icon in the header');
    for (const name of ['Repositories', 'Findings', 'Automations']) {
      assert.ok(await nav.getByRole('link', { name, exact: true }).isVisible(), name);
    }
    await nav.getByRole('link', { name: 'Evaluations', exact: true }).click();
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
    await page.getByRole("link", { name: "Local reports", exact: true }).click();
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
    await page.getByText('Suite failed').waitFor();
    await page.getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Remove', exact: true }).click();
    await page.getByText('Saved in this browser').waitFor();
    assert.equal(await page.getByText('Agent v2').count(), 0);
    const destinations = nav.locator('footer [aria-label="Workspace tools"] a');
    assert.deepEqual(await destinations.evaluateAll(links => links.map(link => link.getAttribute('aria-label'))),
      ['Skills', 'Computers', 'Extensions']);
    for (const link of await destinations.all()) {
      assert.ok(await link.locator('svg').isVisible(), 'each footer destination has an icon');
    }
    const rows = await page.evaluate(() => [...document.querySelectorAll('#navigation-chat-history [data-sidebar-row]')].map(row => {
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
    assert.ok(waiting.accent && waiting.tileLeft != null && waiting.computerRight == null, 'a waiting thread shows the accent line with the folder tile');
    assert.equal(rows.find(row => row.title === 'No folder').tileLeft, undefined, 'no folder, no tile');
    const olderThreads = nav.getByRole('group', { name: 'Older threads' });
    await olderThreads.getByRole('button').click();
    assert.ok(await olderThreads.getByText('Prior review', { exact: true }).isVisible());
    await context.close();
  }
  console.log('sidebar layout ok');
} finally {
  await browser?.close();
  child?.kill();
}
