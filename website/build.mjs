// Builds the website into one folder.
//
//   node website/build.mjs                                   # website/_site
//   node website/build.mjs --base-url https://example.com/   # link previews get absolute URLs
//
// Nothing is generated: index.html, site.css and images/ are the site, and this copies them.
// The pictures in images/ are WEB copies of the repo's own artwork (artwork/readme/banner.png,
// drivers/*/assets/images/large.png, docs/community/images/screen-*.png), made smaller once by
// hand; website/README.md says how to make them again.

import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const siteRoot = dirname(fileURLToPath(import.meta.url));
export const defaultOut = join(siteRoot, '_site');

/**
 * The page as published. A link preview wants an absolute picture address, which only the
 * deployment knows, so with a base URL the preview image and og:url are made absolute.
 *
 * @param {string} [baseUrl]
 * @returns {Promise<string>}
 */
export async function renderIndex(baseUrl) {
  let html = await readFile(join(siteRoot, 'index.html'), 'utf8');
  if (baseUrl) {
    const base = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`;
    html = html
      .replace('content="images/social-preview.jpg"', `content="${base}images/social-preview.jpg"`)
      .replace('<meta property="og:type"', `<meta property="og:url" content="${base}">\n<meta property="og:type"`)
      .replace('<link rel="stylesheet"', `<link rel="canonical" href="${base}">\n<link rel="stylesheet"`);
  }
  return html;
}

/**
 * @param {string} [outDir]
 * @param {string} [baseUrl]
 */
export async function buildSite(outDir = defaultOut, baseUrl) {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, 'index.html'), await renderIndex(baseUrl));
  await cp(join(siteRoot, 'site.css'), join(outDir, 'site.css'));
  await cp(join(siteRoot, 'images'), join(outDir, 'images'), { recursive: true });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { values } = parseArgs({
    options: { out: { type: 'string' }, 'base-url': { type: 'string' } },
  });
  const out = values.out ? resolve(values.out) : defaultOut;
  await buildSite(out, values['base-url']);
  console.log(`Built the website in ${out}`);
}
