import { readFile, writeFile, copyFile } from 'node:fs/promises';
import { join } from 'node:path';

// The website forwards /docs/* unchanged. Keep old bookmarks on the docs
// project working without a catch-all that would also redirect the proxy.
export async function preparePages(dist, pages) {
  const base = 'https://0.security/docs';
  const rules = new Map();
  for (const line of (await readFile(join(dist, 'docs/_redirects'), 'utf8')).split('\n')) {
    if (!line.startsWith('/')) continue;
    const [from, to, status] = line.split(/\s+/);
    const destination = to.startsWith('/') ? base + to : to;
    rules.set(from, destination + ' ' + status);
    rules.set('/docs' + from, destination + ' ' + status);
  }
  for (const page of pages.keys()) {
    if (!page.endsWith('/')) continue;
    const old = page.slice('/docs'.length);
    for (const source of [old, old.slice(0, -1)]) {
      if (source && !rules.has(source)) rules.set(source, base + old + ' 301');
    }
  }
  for (const path of ['deployment.json', 'sitemap-index.xml', 'sitemap-0.xml',
    'favicon.svg', 'favicon.ico', 'apple-touch-icon.png', 'favicon-16x16.png', 'favicon-32.png',
    '_astro/*', 'pagefind/*', 'fonts/*', 'media/*']) {
    rules.set('/' + path, base + '/' + path.replace('*', ':splat') + ' 301');
  }
  const redirects = Array.from(rules, ([path, target]) => path + ' ' + target);
  await writeFile(join(dist, '_redirects'), redirects.join('\n') + '\n');
  await copyFile(join(dist, 'docs/_headers'), join(dist, '_headers'));
  await copyFile(join(dist, 'docs/404.html'), join(dist, '404.html'));
}
