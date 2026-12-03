#!/usr/bin/env node
/**
 * Puts the marketing site (@codetinder/site), the swiping app (@codetinder/web) and this package's
 * _headers into dist/, the one assets directory wrangler.jsonc serves. The site keeps its paths; the
 * app's built files go beside them in assets/, and its index.html in _app/, which the Worker answers
 * the app's pages with. Both must be built, and the site must have a 404.html: it is what every other
 * path answers with. `--allow-missing` (for `wrangler dev`, which only needs the directory) assembles
 * whatever is there and warns about the rest.
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const siteDir = path.resolve(packageDir, '../site/dist');
const webDir = path.resolve(packageDir, '../web/dist');
const out = path.join(packageDir, 'dist');
const isMissingAllowed = process.argv.includes('--allow-missing');

const problems = [
  { file: path.join(siteDir, 'index.html'), fix: 'Run `pnpm -F @codetinder/site build`.' },
  {
    file: path.join(siteDir, '404.html'),
    fix: 'The site needs a 404 page (src/pages/404.astro).',
  },
  { file: path.join(webDir, 'index.html'), fix: 'Run `pnpm -F @codetinder/web build`.' },
  { file: path.join(webDir, 'assets'), fix: 'Run `pnpm -F @codetinder/web build`.' },
].filter(({ file }) => !existsSync(file));

for (const { file, fix } of problems) {
  const message = `${path.relative(packageDir, file)} is missing. ${fix}`;
  if (!isMissingAllowed) throw new Error(message);
  console.warn(`Warning: ${message}`);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const { from, to } of [
  { from: siteDir, to: out },
  { from: path.join(webDir, 'assets'), to: path.join(out, 'assets') },
  { from: path.join(webDir, 'index.html'), to: path.join(out, '_app/index.html') },
]) {
  if (existsSync(from)) cpSync(from, to, { recursive: true });
}
copyFileSync(path.join(packageDir, '_headers'), path.join(out, '_headers'));
console.log('Assembled the site, the app and _headers into dist/.');
