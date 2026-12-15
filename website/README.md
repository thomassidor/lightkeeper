# The website

Lightkeeper's one-page website, published at its own address by `npm run deploy:website`. Not
bundled into the app (`.homeyignore` keeps `/website` out).

```sh
npm run build:website            # website/_site, open index.html in a browser
npm run deploy:website           # build for the real address, then run the deploy command
npm run deploy:website -- --dry-run
```

- `index.html`, `site.css` and `images/` are the site. No generator: what is here is what is
  published. English only.
- **No script but the analytics tag, no inline style, nothing from another site.** The host
  serves it under a strict Content-Security-Policy and proxies `/_tk/*` on the site's own address
  to its first-party analytics; `test/unit/website.test.ts` fails if the page grows any other
  script, inline style or outside file, or names a picture the built folder lacks.
- **The build adds what only the address can make**: absolute preview and canonical links, a
  JSON-LD `SoftwareApplication` block (a data block, which the CSP does not block; its
  `softwareVersion` is read from `app.json`), `robots.txt` and `sitemap.xml`.
- **The pictures are web copies of the repo's own artwork**, made smaller once:
  `banner.webp` and `social-preview.jpg` from `artwork/readme/banner.png`, `device-*.webp` from
  `drivers/*/assets/images/large.png`, `screen-*.webp` from `docs/community/images/`, `mark.svg`
  from `artwork/masters/logo-mark-master.svg`. The *Works well with* cards' pictures are
  copies from the other apps' repos (`related-*.webp`, 760px wide; their marks as `related-*.svg`). When those change, re-export (Pillow: WebP q78-85,
  devices at 400px) rather than pointing the page at the originals, which are ten times the size.
- The address and the deploy command are not in this public repo. Put them in `website/local.env`
  (gitignored) or the environment:

  ```sh
  LK_WEBSITE_URL=https://lightkeeper.example.com/
  LK_WEBSITE_DEPLOY=node ../sitekeeper/bin/hostctl deploy lightkeeper.example.com --dir {dir}
  ```

  `{dir}` becomes the built folder.
