import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { buildApp } from '../src/app.ts';

const execFileAsync = promisify(execFile);
const webDir = resolve('web');

test('generated favicon and manifest assets stay in sync with web/admin.css tokens', async () => {
  await execFileAsync(process.execPath, [resolve('scripts/icons.mjs')]);

  const ico = await readFile(join(webDir, 'favicon.ico'));
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 3);
  assert.deepEqual([0, 1, 2].map(index => ico[6 + index * 16]), [16, 32, 48]);

  for (const [file, size] of [['favicon-96x96.png', 96], ['apple-touch-icon.png', 180]] as const) {
    const png = await readFile(join(webDir, file));
    assert.deepEqual(png.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    assert.equal(png.readUInt32BE(16), size);
    assert.equal(png.readUInt32BE(20), size);
  }

  const svg = await readFile(join(webDir, 'icon.svg'), 'utf8');
  assert.match(svg, /fill="#1b3037"/);
  assert.match(svg, /stroke="#8de0cd"/);

  const manifest = JSON.parse(await readFile(join(webDir, 'site.webmanifest'), 'utf8'));
  assert.deepEqual(manifest.icons, [
    { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml' },
    { src: '/favicon-96x96.png', sizes: '96x96', type: 'image/png' },
    { src: '/apple-touch-icon.png', sizes: '180x180', type: 'image/png' },
  ]);
});

test('console HTML links and HTTP routes serve stable raster and vector favicons', async () => {
  await mkdir('.tmp', { recursive: true });
  const root = await mkdtemp(resolve('.tmp', 'favicons-'));
  const app = await buildApp({ dataDir: join(root, 'server') });
  try {
    const rootRedirect = await app.inject('/');
    assert.equal(rootRedirect.statusCode, 302);
    assert.equal(rootRedirect.headers.location, '/admin/');

    const htmlResponse = await app.inject('/admin/');
    assert.equal(htmlResponse.statusCode, 200);
    const html = htmlResponse.body;
    assert.doesNotMatch(html, /data:image\/svg\+xml/);
    for (const expectedLink of [
      '<link rel="icon" href="/favicon.ico" sizes="16x16 32x32 48x48" type="image/x-icon">',
      '<link rel="shortcut icon" href="/favicon.ico">',
      '<link rel="icon" href="/favicon-96x96.png" sizes="96x96" type="image/png">',
      '<link rel="icon" href="/icon.svg" sizes="any" type="image/svg+xml">',
      '<link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180">',
      '<link rel="manifest" href="/site.webmanifest">',
    ]) {
      assert.ok(html.includes(expectedLink), `missing link tag: ${expectedLink}`);
    }

    const expectedAssets = [
      ['/favicon.ico', 'favicon.ico', /^image\/x-icon/],
      ['/favicon-96x96.png', 'favicon-96x96.png', /^image\/png/],
      ['/apple-touch-icon.png', 'apple-touch-icon.png', /^image\/png/],
      ['/icon.svg', 'icon.svg', /^image\/svg\+xml/],
      ['/site.webmanifest', 'site.webmanifest', /^application\/manifest\+json/],
    ] as const;

    for (const [url, file, typePattern] of expectedAssets) {
      const response = await app.inject(url);
      assert.equal(response.statusCode, 200, url);
      assert.match(String(response.headers['content-type']), typePattern, url);
      assert.equal(response.headers['x-content-type-options'], 'nosniff', url);
      assert.equal(response.headers['cache-control'], 'public, max-age=86400', url);
      assert.deepEqual(response.rawPayload, await readFile(join(webDir, file)), url);
    }

    const schema = (await app.inject('/api/v1/openapi.json')).json();
    for (const path of ['/', '/favicon.ico', '/favicon-96x96.png', '/apple-touch-icon.png', '/icon.svg', '/site.webmanifest']) {
      assert.equal(schema.paths[path], undefined, `public asset route ${path} should be hidden from OpenAPI`);
    }
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
