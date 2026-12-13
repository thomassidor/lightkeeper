// npm run deploy:website [-- --dry-run]
//
// Builds the website for its real address and hands the folder to a deploy command. Both live
// outside the repository, in the environment or in website/local.env (gitignored), because this
// public repo names no host:
//
//   LK_WEBSITE_URL=https://lightkeeper.example.com/
//   LK_WEBSITE_DEPLOY=node ../sitekeeper/bin/hostctl deploy lightkeeper.example.com --dir {dir}
//
// {dir} becomes the built folder. --dry-run builds it and prints the command.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { buildSite, defaultOut, siteRoot } from './build.mjs';

const localEnv = join(siteRoot, 'local.env');

function setting(name) {
  const file = existsSync(localEnv) ? parseEnv(readFileSync(localEnv, 'utf8')) : {};
  const value = process.env[name] ?? file[name];
  if (!value) throw new Error(`needs ${name} in the environment or in ${localEnv}`);
  return value;
}

const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean', default: false } } });
const url = new URL(setting('LK_WEBSITE_URL'));
const template = setting('LK_WEBSITE_DEPLOY');
if (!template.includes('{dir}')) throw new Error('LK_WEBSITE_DEPLOY needs {dir} where the folder goes');
const command = template.replaceAll('{dir}', `"${defaultOut}"`);

await buildSite(defaultOut, url.href);
console.log(`Built the website for ${url.href}`);
if (values['dry-run']) {
  console.log(`Would run: ${command}`);
} else {
  const { status, error } = spawnSync(command, { shell: true, stdio: 'inherit' });
  if (error) throw error;
  if (status !== 0) process.exit(status ?? 1);
  console.log(`The website is at ${url.href}`);
}
