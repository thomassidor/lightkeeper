/**
 * The website (website/, published by `npm run deploy:website`). Two properties a
 * look in a browser would not catch: every file the page or its stylesheet names
 * is in the built folder, and the page loads nothing from another site — no
 * inline script or style either, because the host serves it under a CSP of
 * `default-src 'self'` with no 'unsafe-inline'. Its one script is the host's
 * first-party analytics (/_ek/script.js, from the site's own address); the built page adds one
 * `application/ld+json` data block, which a browser does not run.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..', '..');
const html = readFileSync(join(root, 'website/index.html'), 'utf8');
const css = readFileSync(join(root, 'website/site.css'), 'utf8');

function localRefs(): string[] {
  const attrs = [...html.matchAll(/(?:src|href|content)="([^"#][^"]*)"/g)].map(m => m[1]!);
  const urls = [...css.matchAll(/url\("?([^")]+)"?\)/g)].map(m => m[1]!);
  return [...attrs, ...urls].filter(ref => /\.(webp|png|jpg|svg|css)$/.test(ref) && !/^[a-z]+:/.test(ref));
}

describe('the website', () => {
  test('every picture and stylesheet it names ends up in the built folder', async () => {
    const out = mkdtempSync(join(tmpdir(), 'lk-site-'));
    try {
      const { buildSite } = await import('../../website/build.mjs');
      await buildSite(out, 'https://example.com/');
      const refs = localRefs();
      assert.ok(refs.length > 10, 'the page names its pictures');
      assert.deepEqual(refs.filter(ref => !existsSync(join(out, ref))), []);
      const built = readFileSync(join(out, 'index.html'), 'utf8');
      assert.match(built, /content="https:\/\/example\.com\/images\/social-preview\.jpg"/);
      assert.match(built, /<meta property="og:url" content="https:\/\/example\.com\/">/);

      const scripts = [...built.matchAll(/<script\b([^>]*)>([^]*?)<\/script>/gi)];
      assert.deepEqual(scripts.map(m => m[1]), [' defer src="/_ek/script.js" data-outbound data-downloads', ' type="application/ld+json"']);
      const ld = JSON.parse(scripts[1]![2]!);
      const app = JSON.parse(readFileSync(join(root, 'app.json'), 'utf8'));
      assert.equal(ld['@type'], 'SoftwareApplication');
      assert.equal(ld.url, 'https://example.com/');
      assert.equal(ld.image, 'https://example.com/images/social-preview.jpg');
      assert.equal(ld.softwareVersion, app.version);

      assert.equal(readFileSync(join(out, 'robots.txt'), 'utf8'), 'User-agent: *\nAllow: /\n\nSitemap: https://example.com/sitemap.xml\n');
      assert.match(readFileSync(join(out, 'sitemap.xml'), 'utf8'), /<loc>https:\/\/example\.com\/<\/loc>/);
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  test('loads nothing from another site, and nothing inline', () => {
    const scripts = [...html.matchAll(/<script\b[^>]*>[^]*?<\/script>/gi)].map(m => m[0]);
    assert.deepEqual(scripts, ['<script defer src="/_ek/script.js" data-outbound data-downloads></script>']);
    assert.doesNotMatch(html, /\sstyle="/i);
    assert.doesNotMatch(html, /<style/i);
    for (const m of html.matchAll(/<(?:img|link)[^>]+(?:src|href)="(https?:[^"]+)"/g))
      assert.fail(`loads ${m[1]}`);
    assert.doesNotMatch(css, /url\("?https?:/);
    assert.doesNotMatch(css, /@import/);
  });

  test('every picture but the one beside the name says what it shows', () => {
    const empty = [...html.matchAll(/<img\b[^>]*\salt=""[^>]*>/g)].map(m => /src="([^"]+)"/.exec(m[0])![1]);
    assert.deepEqual(empty, ['images/favicon.svg']);
  });

  test('every outbound link is https', () => {
    const insecure = [...html.matchAll(/href="(http:[^"]+)"/g)].map(m => m[1]);
    assert.deepEqual(insecure, []);
  });
});
