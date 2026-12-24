import { defineMiddleware } from 'astro:middleware';

// Astro prefixes generated assets and Starlight navigation. Author-written
// Markdown, MDX and HTML links stay relative to the documentation root.
export const onRequest = defineMiddleware(async (_, next) => {
  const response = await next();
  if (!response.headers.get('content-type')?.includes('text/html')) return response;
  const base = import.meta.env.BASE_URL.replace(/\/$/, '');
  const html = (await response.text()).replace(
    /(<(?:a|link|img|source|video)\b[^>]*?\s(?:href|src|poster)=["'])(\/(?!\/)[^"']*)/gi,
    (_, attr, path) => attr + (path === base || path.startsWith(base + '/') ? path : base + path),
  );
  return new Response(html, response);
});
