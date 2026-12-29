import { readFile, readdir, writeFile, access } from 'node:fs/promises';
import { resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preparePages } from './docs-pages.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = resolve(root, 'docs/dist');
const args = process.argv.slice(2);
const revision = process.env.GITHUB_SHA;
const errors = [];
const pages = new Map();
async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) await walk(path);
    else if (entry.name.endsWith('.html')) {
      const url = '/' + relative(dist, path).replaceAll('\\', '/').replace(/index\.html$/, '');
      pages.set(url, await readFile(path, 'utf8'));
    }
  }
}
await walk(resolve(dist, 'docs'));
function route(url) { return url.endsWith('/') || url.endsWith('.html') ? url : url + '/'; }
async function checkLink(href, source) {
  const url = new URL(href.replaceAll('&amp;', '&'), 'https://0.security' + source);
  if (url.origin !== 'https://0.security') return;
  if (!url.pathname.startsWith('/docs/')) {
    if (href.startsWith('/')) errors.push(source + ': link outside docs ' + href);
    return;
  }
  const target = route(decodeURIComponent(url.pathname));
  if (!pages.has(target)) {
    try { await access(resolve(dist, '.' + decodeURIComponent(url.pathname))); }
    catch { errors.push(`${source}: missing ${href}`); }
  } else if (url.hash) {
    const id = decodeURIComponent(url.hash.slice(1));
    const ids = [...pages.get(target).matchAll(/\bid=["']([^"']+)["']/g)].map(m => m[1]);
    if (!ids.includes(id)) errors.push(`${source}: missing anchor ${href}`);
  }
}
for (const [url, html] of pages) {
  if (url !== '/docs/404.html' && !html.includes('rel="canonical" href="https://0.security/docs/')) {
    errors.push(url + ': missing docs canonical URL');
  }
  for (const match of html.matchAll(/\bhref=["']([^"']+)["']/g)) {
    if (url === '/docs/404.html' && match[1] === 'https://0.security/docs/404/') continue;
    if (!/^(mailto:|tel:|javascript:|data:)/.test(match[1])) await checkLink(match[1], url);
  }
}
const readme = await readFile(resolve(root, 'README.md'), 'utf8');
const localLinks = [...readme.matchAll(/(?:src|href|srcset)=["']([^"']+)["']|\]\(([^)]+)\)/g)].map(match => match[1] || match[2]).filter(href => !/^(?:[a-z]+:|#)/i.test(href));
for (const href of localLinks) {
  try { await access(resolve(root, decodeURIComponent(href.split('#')[0]))); }
  catch { errors.push(`README.md: missing ${href}`); }
}
const docsLinks = [...new Set([...readme.matchAll(/https:\/\/0\.security\/docs\/[^\s)"<>]*/g)].map(m => m[0]))];
for (const href of docsLinks) await checkLink(href, '/');
if (errors.length) throw new Error(`Broken docs links (${errors.length}):\n${errors.join('\n')}`);
console.log(`Checked ${pages.size} built pages and ${docsLinks.length} README documentation links.`);
if (args.includes('--write-marker')) {
  if (!revision) throw new Error('GITHUB_SHA is required to write the deployment marker.');
  await preparePages(dist, pages);
  await writeFile(resolve(dist, 'docs/deployment.json'), JSON.stringify({ revision }) + '\n');
}
if (args.includes('--live')) {
  if (!revision) throw new Error('GITHUB_SHA is required to verify the deployment.');
  const base = process.env.DOCS_SITE_URL || 'https://0.security';
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const response = await fetch(`${base}/docs/deployment.json?revision=${revision}`, { signal: AbortSignal.timeout(15000), cache: 'no-store' });
      if (!response.ok || (await response.json()).revision !== revision) throw new Error('Custom domain is not serving the deployed revision.');
      const livePaths = [...new Set([...pages.keys()].filter(path => path !== '/docs/404.html').concat(docsLinks.map(href => new URL(href).pathname)))];
      for (const path of livePaths) {
        const url = new URL(path, base); url.searchParams.set('revision', revision);
        const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw new Error(`${url.pathname}: HTTP ${response.status}`);
      }
      console.log(`Verified ${base} serves ${revision} and all ${pages.size - 1} documentation routes.`);
      process.exit(0);
    } catch (error) {
      if (attempt === 11) throw error;
      console.log(`Waiting for public docs deployment (${attempt + 1}/12): ${error.message}`);
      await new Promise(resolve => setTimeout(resolve, 10000));
    }
  }
}
