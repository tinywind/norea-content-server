import assert from 'node:assert/strict';
import { test } from 'node:test';
import { request as httpRequest } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import Fastify from 'fastify';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { buildApp } from '../src/app.ts';
import { openDatabase } from '../src/db.ts';
import { digest } from '../src/packages.ts';
import { consoleHeaders, deviceHeaders } from './access.ts';

export function metadata() {
  return { schemaVersion: 1, identity: { pluginId: 'example', novelId: 'Book', novelPath: '/books/1?lang=ko' },
    novel: { name: 'Book', author: 'Author', artist: null, summary: 'Summary', status: 'Ongoing', rating: 4.5, genres: 'Fantasy', isLocal: false },
    cover: { fileName: 'cover.png', contentType: 'image/png' }, chapters: {} };
}
const id = digest(JSON.stringify(['example', '/books/1?lang=ko']));
async function fixture() {
  await mkdir('.tmp', { recursive: true });
  const dataDir = await mkdtemp(resolve('.tmp/works-'));
  const app = await buildApp({ dataDir, anonymousRead: false });
  const headers = await deviceHeaders(app);
  return { app, dataDir, headers, close: async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); } };
}

test('identity-checked deletion rejects mismatches and returns a compact tombstone', async () => {
  const f = await fixture();
  try {
    const url = `/api/v1/works/${id}`;
    const original = metadata();
    original.novel.summary = 'metadata '.repeat(2000);
    const uploaded = await f.app.inject({ method: 'PUT', url, headers: f.headers, payload: original });
    assert.equal(uploaded.statusCode, 200);
    const capabilities = (await f.app.inject('/api/v1/capabilities')).json();
    assert.equal(capabilities.workDeleteIdentityCheckVersion, 1);
    const query = new URLSearchParams({ ...original.identity, novelId: 'different' });
    const conflict = await f.app.inject({ method: 'DELETE', url: `${url}?${query}`, headers: f.headers });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().code, 'work-identity-mismatch');
    assert.equal((await f.app.inject({ url, headers: f.headers })).statusCode, 200);
    await readFile(join(f.dataDir, 'contents/example/Book/novel.json'));
    query.set('novelId', original.identity.novelId);
    const deletion = { method: 'DELETE' as const, url: `${url}?${query}`,
      headers: { ...f.headers, 'content-type': 'application/vnd.norea.work-identity-delete+json' }, payload: '{}' };
    const removed = await f.app.inject(deletion);
    assert.equal(removed.statusCode, 200);
    assert.ok(removed.rawPayload.length < 600);
    assert.deepEqual(removed.json().metadata.identity, original.identity);
    assert.deepEqual(removed.json().metadata.chapters, {});
    assert.equal(removed.json().metadata.cover, null);
    assert.equal(removed.json().deleted, true);
    assert.equal((await f.app.inject(deletion)).statusCode, 404);
  } finally { await f.close(); }
});

test('the conditional request media type prevents an older server from running an unguarded deletion', async () => {
  const legacy = Fastify();
  let invoked = false;
  legacy.delete('/api/v1/works/:id', async () => { invoked = true; return {}; });
  try {
    const response = await legacy.inject({
      method: 'DELETE', url: `/api/v1/works/${id}?pluginId=example&novelPath=%2Fother`,
      headers: { 'content-type': 'application/vnd.norea.work-identity-delete+json' }, payload: '{}',
    });
    assert.equal(response.statusCode, 415);
    assert.equal(invoked, false);
  } finally { await legacy.close(); }
});

test('work history keeps the current revision, pages by uncompressed bytes and negotiates gzip', async () => {
  const f = await fixture();
  try {
    const original = { ...metadata(), cover: { fileName: 'cover.svg', contentType: 'image/svg+xml' } };
    await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: original });
    const summary = 'a'.repeat(4_500_000);
    for (const [novelId, novelPath] of [['Book', original.identity.novelPath], ['Other', '/other']]) {
      const workId = digest(JSON.stringify([original.identity.pluginId, novelPath]));
      const response = await f.app.inject({ method: 'PUT', url: `/api/v1/works/${workId}`, headers: f.headers, payload: {
        ...original, identity: { ...original.identity, novelId, novelPath }, novel: { ...original.novel, summary },
      } });
      assert.equal(response.statusCode, 200);
    }
    const compressed = await f.app.inject({ url: '/api/v1/works?after=0', headers: { ...f.headers, 'accept-encoding': 'gzip' } });
    assert.equal(compressed.headers['content-encoding'], 'gzip');
    const first = JSON.parse(gunzipSync(compressed.rawPayload).toString());
    assert.equal(first.items.length, 1);
    assert.equal(first.items[0].metadata.novel.summary.length, summary.length);
    assert.equal(first.hasMore, true);
    const second = (await f.app.inject({ url: `/api/v1/works?after=${first.cursor}`, headers: f.headers })).json();
    assert.equal(second.items.length, 1);
    assert.equal(second.hasMore, false);
    assert.ok(second.cursor > first.cursor);
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><desc>' + 'c'.repeat(4096) + '</desc></svg>');
    const upload = await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}/cover`, headers: { ...f.headers, 'content-type': 'image/svg+xml' }, payload: svg });
    assert.equal(upload.statusCode, 200);
    const cover = await f.app.inject({ url: `/api/v1/works/${id}/cover`, headers: { ...f.headers, 'accept-encoding': 'gzip' } });
    assert.equal(cover.headers['content-type'], 'image/svg+xml');
    assert.equal(cover.headers['content-encoding'], undefined);
    assert.deepEqual(cover.rawPayload, svg);
  } finally { await f.close(); }
});

test('catalog detail stays compact and work validators follow metadata changes', async () => {
  const f = await fixture();
  try {
    const url = `/api/v1/works/${id}`;
    const summaryUrl = `/api/v1/catalog/works/${id}`;
    assert.equal((await f.app.inject({ url: summaryUrl, headers: f.headers })).statusCode, 404);
    const original = { ...metadata(), chapters: { '1': 'First' } };
    await f.app.inject({ method: 'PUT', url, headers: f.headers, payload: original });
    const detail = await f.app.inject({ url: summaryUrl, headers: f.headers });
    assert.equal(detail.statusCode, 200);
    assert.deepEqual(detail.json().identity, original.identity);
    assert.equal(detail.json().chapters, undefined);
    const response = await f.app.inject({ url, headers: f.headers });
    assert.match(String(response.headers.etag), /^"[a-f0-9]{64}"$/);
    const conditional = { url, headers: { ...f.headers, 'if-none-match': String(response.headers.etag) } };
    const unchanged = await f.app.inject(conditional);
    assert.equal(unchanged.statusCode, 304);
    assert.equal(unchanged.body, '');
    await f.app.inject({ method: 'PUT', url, headers: f.headers, payload: { ...original, novel: { ...original.novel, name: 'Updated' } } });
    const updated = await f.app.inject(conditional);
    assert.equal(updated.statusCode, 200);
    assert.notEqual(updated.headers.etag, response.headers.etag);
    assert.equal(updated.json().metadata.novel.name, 'Updated');
  } finally { await f.close(); }
});

test('restores minimal work files and local covers without source URLs or exact optional fields', async () => {
  await mkdir('.tmp', { recursive: true });
  const dataDir = await mkdtemp(resolve('.tmp/minimal-work-'));
  const directory = join(dataDir, 'contents/example/Book');
  await mkdir(directory, { recursive: true });
  const document = { identity: { pluginId: 'example', novelId: 'Book', novelPath: '/books/1?lang=ko' },
    novel: { name: 'Book', cover: 'https://removed.invalid/cover.jpg' }, extra: true };
  await writeFile(join(directory, 'novel.json'), JSON.stringify(document));
  const bytes = Buffer.from('stored cover');
  await writeFile(join(directory, 'cover.jpg'), bytes);
  const app = await buildApp({ dataDir, anonymousRead: true });
  try {
    const work = await app.inject(`/api/v1/works/${id}`);
    assert.equal(work.statusCode, 200);
    assert.equal(work.json().hasCover, true);
    assert.deepEqual(work.json().metadata.cover, { fileName: 'cover.jpg', contentType: 'image/jpeg' });
    assert.equal(work.json().metadata.novel.author, null);
    assert.equal(JSON.stringify(work.json()).includes('https://'), false);
    const admin = await consoleHeaders(app, dataDir);
    const cover = await app.inject({ url: `/api/v1/admin/works/${id}/cover`, headers: admin });
    assert.equal(cover.statusCode, 200);
    assert.deepEqual(cover.rawPayload, bytes);
    assert.equal(await readFile(join(directory, 'novel.json'), 'utf8'), JSON.stringify(document));
  } finally { await app.close(); await rm(dataDir, { recursive: true, force: true }); }
});

for (const access of ['console', 'device']) test(`${access} work deletion removes the whole folder and DB rows while preserving device copies and durable tombstones`, async () => {
  const f = await fixture();
  try {
    await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: metadata() });
    await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}/cover`, headers: { ...f.headers, 'content-type': 'image/png' }, payload: Buffer.from('cover') });
    const form = new FormData();
    form.append('metadata', JSON.stringify({ packageVersion: 1, layout: 'chapter-files', identity: { ...metadata().identity, chapterPath: '/chapter/1' }, novel: { name: 'Book', isLocal: false }, chapter: { name: 'First', position: 1, contentType: 'html', page: '1' }, bodyPath: 'content.html', files: [{ path: 'content.html', size: 4, modifiedAt: 1 }] }));
    form.append('content.html', new Blob(['body']), 'content.html');
    const request = new Request('http://localhost', { method: 'POST', body: form });
    const upload = await f.app.inject({ method: 'POST', url: '/api/v1/chapter-files', headers: { ...f.headers, 'content-type': request.headers.get('content-type')! }, payload: Buffer.from(await request.arrayBuffer()) });
    assert.equal(upload.statusCode, 200, upload.body);
    const db = openDatabase(f.dataDir);
    const directory = (db.prepare('SELECT directory FROM works WHERE id=?').get(id) as { directory: string }).directory;
    await writeFile(join(f.dataDir, directory, 'source-file.txt'), 'Part of the selected server folder');
    const sibling = join(f.dataDir, directory, '..', 'other-work'); await mkdir(sibling); await writeFile(join(sibling, 'keep.txt'), 'Other work');
    assert.equal((await f.app.inject({ method: 'DELETE', url: `/api/v1/admin/works/${id}`, headers: f.headers })).statusCode, 403);
    const response = await f.app.inject({ method: 'DELETE', url: `/api/v1/${access === 'console' ? 'admin/' : ''}works/${id}`,
      headers: access === 'console' ? await consoleHeaders(f.app, f.dataDir) : f.headers });
    assert.equal(response.statusCode, 200, response.body);
    await assert.rejects(readdir(join(f.dataDir, directory)), /ENOENT/);
    assert.equal(await readFile(join(sibling, 'keep.txt'), 'utf8'), 'Other work');
    for (const table of ['works', 'chapters']) assert.equal((db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n, 0);
    assert.equal((await f.app.inject({ url: '/api/v1/catalog/works', headers: f.headers })).json().total, 0);
    const history = (await f.app.inject({ url: '/api/v1/works', headers: f.headers })).json().items;
    assert.equal(history.length, 1);
    assert.equal(history[0].deleted, true);
    assert.equal((await f.app.inject({ url: '/api/v1/catalog/changes', headers: f.headers })).json().items.at(-1).deleted, true);
    assert.equal((await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: metadata() })).statusCode, 410);
    await f.app.close();
    const restarted = await buildApp({ dataDir: f.dataDir });
    assert.equal((await restarted.inject('/api/v1/works')).json().items.at(-1).deleted, true);
    assert.equal((await restarted.inject('/api/v1/catalog/changes')).json().items.at(-1).deleted, true);
    assert.equal((await restarted.inject({ method: 'PUT', url: `/api/v1/works/${id}?restore=true`, headers: f.headers, payload: metadata() })).statusCode, 200);
    await restarted.close(); db.close();
  } finally { await f.close(); }
});

test('device work deletion requires a registered unblocked device and preserves files on rejected requests', async () => {
  const f = await fixture();
  const db = openDatabase(f.dataDir);
  try {
    await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: metadata() });
    const directory = (db.prepare('SELECT directory FROM works WHERE id=?').get(id) as { directory: string }).directory;
    const original = await readFile(join(f.dataDir, directory, 'novel.json'), 'utf8');
    const url = `/api/v1/works/${id}`;
    assert.equal((await f.app.inject({ method: 'DELETE', url })).statusCode, 401);
    assert.equal((await f.app.inject({ method: 'DELETE', url, headers: { authorization: `Bearer ${'0'.repeat(64)}` } })).statusCode, 401);
    const admin = await consoleHeaders(f.app, f.dataDir);
    assert.equal((await f.app.inject({ method: 'DELETE', url, headers: admin })).statusCode, 403);
    db.prepare('UPDATE devices SET blocked=1').run();
    assert.equal((await f.app.inject({ method: 'DELETE', url, headers: f.headers })).statusCode, 403);
    assert.equal(await readFile(join(f.dataDir, directory, 'novel.json'), 'utf8'), original);
    assert.equal((db.prepare('SELECT count(*) AS n FROM works').get() as { n: number }).n, 1);
    assert.equal((db.prepare('SELECT count(*) AS n FROM work_tombstones').get() as { n: number }).n, 0);
  } finally { db.close(); await f.close(); }
});

for (const access of ['console', 'device']) test(`metadata upload started before ${access} work deletion cannot restore it after its body finishes`, async () => {
  const f = await fixture();
  const db = openDatabase(f.dataDir);
  try {
    await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: metadata() });
    const admin = await consoleHeaders(f.app, f.dataDir);
    const address = await f.app.listen({ host: '127.0.0.1', port: 0 });
    const body = Buffer.from(JSON.stringify(metadata()));
    db.prepare('UPDATE devices SET last_seen_at=0').run();
    let resolve!: (status: number) => void;
    const finished = new Promise<number>(done => { resolve = done; });
    const request = httpRequest(`${address}/api/v1/works/${id}?restore=true`, { method: 'PUT', headers: { ...f.headers, 'content-type': 'application/json', 'content-length': body.length } }, response => { response.resume(); resolve(response.statusCode!); });
    request.write(body.subarray(0, 16));
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((db.prepare('SELECT last_seen_at AS n FROM devices').get() as { n: number }).n > 0) break;
      await delay(5);
    }
    assert.ok((db.prepare('SELECT last_seen_at AS n FROM devices').get() as { n: number }).n > 0);
    assert.equal((await f.app.inject({ method: 'DELETE', url: `/api/v1/${access === 'console' ? 'admin/' : ''}works/${id}`,
      headers: access === 'console' ? admin : f.headers })).statusCode, 200);
    request.end(body.subarray(16));
    assert.equal(await finished, 410);
    assert.equal((await f.app.inject({ url: `/api/v1/works/${id}`, headers: f.headers })).statusCode, 404);
  } finally { db.close(); await f.close(); }
});

for (const access of ['console', 'device']) test(`cover upload started before ${access} work deletion cannot overwrite a restored cover`, { timeout: 5000 }, async () => {
  const f = await fixture();
  const db = openDatabase(f.dataDir);
  let request: ReturnType<typeof httpRequest> | undefined;
  try {
    assert.equal((await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: metadata() })).statusCode, 200);
    const admin = await consoleHeaders(f.app, f.dataDir);
    const address = await f.app.listen({ host: '127.0.0.1', port: 0 });
    const body = Buffer.alloc(128 * 1024, 65);
    db.prepare('UPDATE devices SET last_seen_at=0').run();
    let finish!: (result: number | Error) => void;
    const finished = new Promise<number | Error>(done => { finish = done; });
    request = httpRequest(`${address}/api/v1/works/${id}/cover`, { method: 'PUT', headers: { ...f.headers, 'content-type': 'image/png', 'content-length': body.length } }, response => { response.resume(); finish(response.statusCode!); });
    request.on('error', finish);
    request.write(body.subarray(0, 16));
    for (let attempt = 0; attempt < 100; attempt++) {
      if ((db.prepare('SELECT last_seen_at AS n FROM devices').get() as { n: number }).n > 0) break;
      await delay(5);
    }
    assert.ok((db.prepare('SELECT last_seen_at AS n FROM devices').get() as { n: number }).n > 0);
    assert.equal((await f.app.inject({ method: 'DELETE', url: `/api/v1/${access === 'console' ? 'admin/' : ''}works/${id}`,
      headers: access === 'console' ? admin : f.headers })).statusCode, 200);
    assert.equal((await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}?restore=true`, headers: f.headers, payload: metadata() })).statusCode, 200);
    const restoredCover = Buffer.from('New cover uploaded after explicit restoration');
    const restored = await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}/cover`, headers: { ...f.headers, 'content-type': 'image/png' }, payload: restoredCover });
    assert.equal(restored.statusCode, 200, restored.body);
    request.end(body.subarray(16));
    assert.equal(await finished, 410);
    assert.deepEqual((await f.app.inject({ url: `/api/v1/works/${id}/cover`, headers: f.headers })).rawPayload, restoredCover);
    assert.equal((await f.app.inject({ url: `/api/v1/works/${id}`, headers: f.headers })).json().sequence, restored.json().sequence);
  } finally { request?.destroy(); db.close(); await f.close(); }
});

test('stores a complete work without chapter packages and transfers authenticated cover bytes', async () => {
  const f = await fixture();
  try {
    const response = await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: metadata() });
    assert.equal(response.statusCode, 200, response.body);
    const first = response.json(); assert.equal(first.id, id); assert.equal(first.hasCover, false); assert.deepEqual(first.metadata, metadata());
    assert.equal((await f.app.inject(`/api/v1/works/${id}`)).statusCode, 401);
    const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
    const upload = await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}/cover`, headers: { ...f.headers, 'content-type': 'image/png' }, payload: image });
    assert.equal(upload.statusCode, 200, upload.body); assert.equal(upload.json().hasCover, true); assert.ok(upload.json().sequence > first.sequence);
    const downloaded = await f.app.inject({ url: `/api/v1/works/${id}/cover`, headers: f.headers });
    assert.deepEqual(downloaded.rawPayload, image); assert.equal(downloaded.headers['content-type'], 'image/png');
    assert.equal((await f.app.inject(`/api/v1/works/${id}/cover`)).statusCode, 401);
    const catalog = (await f.app.inject({ url: `/api/v1/works?after=${first.sequence}&limit=1`, headers: f.headers })).json();
    assert.equal(catalog.items.length, 1); assert.equal(catalog.items[0].hasCover, true); assert.equal(catalog.hasMore, false);
    const admin = await consoleHeaders(f.app, f.dataDir);
    const listed = (await f.app.inject({ url: '/api/v1/admin/works?search=Book', headers: admin })).json();
    assert.equal(listed.total, 1); assert.equal(listed.items[0].chapterCount, 0); assert.equal(listed.items[0].downloadedChapters, 0);
    assert.equal((await f.app.inject({ url: '/api/v1/admin/overview', headers: admin })).json().works, 1);
    assert.deepEqual((await f.app.inject({ url: `/api/v1/admin/works/${id}/cover`, headers: admin })).rawPayload, image);
    assert.equal((await f.app.inject({ url: '/api/v1/admin/works', headers: f.headers })).statusCode, 403);
    assert.equal((await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: admin, payload: metadata() })).statusCode, 403);
    const unchanged = await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: metadata() });
    assert.equal(unchanged.json().sequence, upload.json().sequence);
    const changes = await f.app.inject({ url: '/api/v1/changes?catalogAfter=0&workAfter=0&waitSeconds=0', headers: f.headers });
    assert.equal(changes.statusCode, 200, changes.body); assert.equal(changes.json().workCursor, upload.json().sequence);
  } finally { await f.close(); }
});

test('failed atomic replacement keeps the previous metadata and discards its temporary sibling', async t => {
  const f = await fixture();
  try {
    await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: metadata() });
    const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('Simulated interrupted replace'); }); syncBuiltinESMExports();
    try {
      const response = await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: { ...metadata(), novel: { ...metadata().novel, name: 'Changed' } } });
      assert.equal(response.statusCode, 500);
    } finally { rename.mock.restore(); syncBuiltinESMExports(); }
    assert.deepEqual((await f.app.inject({ url: `/api/v1/works/${id}`, headers: f.headers })).json().metadata, metadata());
    const source = join(f.dataDir, 'contents', 'example'); const folders = await readdir(source);
    assert.deepEqual(await readdir(join(source, folders[0])), ['novel.json']);
  } finally { await f.close(); }
});

test('oversized cover upload preserves existing bytes and work sequence', async () => {
  const f = await fixture();
  try {
    await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: metadata() });
    const headers = { ...f.headers, 'content-type': 'image/png' };
    const first = (await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}/cover`, headers, payload: Buffer.from('image') })).json();
    const response = await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}/cover`, headers, payload: Buffer.alloc(10 * 1024 ** 2 + 1) });
    assert.equal(response.statusCode, 413);
    assert.equal((await f.app.inject({ url: `/api/v1/works/${id}/cover`, headers: f.headers })).body, 'image');
    assert.equal((await f.app.inject({ url: `/api/v1/works/${id}`, headers: f.headers })).json().sequence, first.sequence);
  } finally { await f.close(); }
});

test('work change waits wake on metadata writes and reject cursors ahead of the durable log', async () => {
  const f = await fixture();
  try {
    const pending = f.app.inject({ url: '/api/v1/changes?catalogAfter=0&workAfter=0&waitSeconds=2', headers: f.headers });
    const waiting = pending.then(response => response);
    await new Promise(resolve => setTimeout(resolve, 30));
    const write = await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: metadata() });
    const result = await waiting;
    assert.equal(result.statusCode, 200); assert.equal(result.json().workCursor, write.json().sequence);
    assert.equal((await f.app.inject({ url: `/api/v1/changes?catalogAfter=0&workAfter=${write.json().sequence + 1}&waitSeconds=0`, headers: f.headers })).statusCode, 409);
  } finally { await f.close(); }
});

test('rejects unsafe metadata and identity mismatches without replacing a valid document', async () => {
  const f = await fixture();
  try {
    assert.equal((await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: metadata() })).statusCode, 200);
    const variants = [
      { ...metadata(), novel: { ...metadata().novel, rating: 6 } },
      { ...metadata(), identity: { pluginId: 'example', novelPath: 'https://toki45.com/novel/123' } },
      { ...metadata(), identity: { pluginId: 'example', novelPath: '//toki45.com/novel/123' } },
      { ...metadata(), identity: { pluginId: "example", novelPath: "norea-folder:guessed" } },
      { ...metadata(), identity: { pluginId: 'other', novelPath: '/' } },
      { ...metadata(), cover: { ...metadata().cover, fileName: '../cover.png' } },
      { ...metadata(), cover: { ...metadata().cover, fileName: 'cover.json' } },
      { ...metadata(), cover: { ...metadata().cover, fileName: 'cover.PNG' } },
      { ...metadata(), cover: { ...metadata().cover, fileName: 'cover.exe' } },
    ];
    for (const payload of variants) assert.equal((await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload })).statusCode, 400);
    assert.deepEqual((await f.app.inject({ url: `/api/v1/works/${id}`, headers: f.headers })).json().metadata, metadata());
  } finally { await f.close(); }
});

test('catalog pages and change hints read the index without rescanning authoritative files', async () => {
  const f = await fixture();
  try {
    const first = (await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: metadata() })).json();
    const source = join(f.dataDir, 'contents/example'); const [folder] = await readdir(source); const file = join(source, folder, 'novel.json');
    const updated = { ...metadata(), novel: { ...metadata().novel, name: 'File edited now' } };
    await writeFile(file, JSON.stringify(updated));
    const changes = (await f.app.inject({ url: `/api/v1/changes?catalogAfter=0&workAfter=${first.sequence}&waitSeconds=0`, headers: f.headers })).json();
    assert.equal(changes.workCursor, first.sequence);
    const list = (await f.app.inject({ url: `/api/v1/works?after=${first.sequence}`, headers: f.headers })).json();
    assert.deepEqual(list, { items: [], cursor: first.sequence, hasMore: false });
    await writeFile(file, '{broken');
    assert.deepEqual((await f.app.inject({ url: '/api/v1/works', headers: f.headers })).json().items[0], first);
    assert.equal((await f.app.inject({ url: `/api/v1/changes?catalogAfter=0&workAfter=${first.sequence}&waitSeconds=0`, headers: f.headers })).json().workCursor, first.sequence);
    const admin = await consoleHeaders(f.app, f.dataDir);
    assert.equal((await f.app.inject({ url: '/api/v1/admin/works', headers: admin })).statusCode, 200);
    assert.equal((await f.app.inject({ url: `/api/v1/works/${id}`, headers: f.headers })).statusCode, 400);
    await writeFile(file, JSON.stringify(updated));
    const refreshed = (await f.app.inject({ url: `/api/v1/works/${id}`, headers: f.headers })).json();
    assert.deepEqual(refreshed.metadata, updated); assert.ok(refreshed.sequence > first.sequence);
    assert.deepEqual((await f.app.inject({ url: `/api/v1/works?after=${first.sequence}`, headers: f.headers })).json().items, [refreshed]);
  } finally { await f.close(); }
});

test('rebuilds the work cache from authoritative files and retains its folder on title changes', async () => {
  const f = await fixture(); let app = f.app;
  try {
    assert.equal((await app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: metadata() })).statusCode, 200);
    const source = join(f.dataDir, 'contents', 'example'); const folders = await readdir(source); assert.equal(folders.length, 1);
    const file = join(source, folders[0], 'novel.json'); const updated = { ...metadata(), novel: { ...metadata().novel, name: 'Renamed' }, chapters: { '1': 'Opening', '2': 'Not backed up' } };
    await writeFile(file, JSON.stringify(updated));
    await app.close(); app = await buildApp({ dataDir: f.dataDir });
    assert.deepEqual((await app.inject({ url: `/api/v1/works/${id}`, headers: f.headers })).json().metadata, updated);
    const afterRebuild = { ...updated, novel: { ...updated.novel, name: 'Again' } };
    assert.equal((await app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: afterRebuild })).statusCode, 200);
    assert.deepEqual(await readdir(source), folders); assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), afterRebuild);
    await app.close(); await rm(join(f.dataDir, 'metadata.sqlite')); app = await buildApp({ dataDir: f.dataDir });
    const headers = await deviceHeaders(app);
    assert.deepEqual((await app.inject({ url: `/api/v1/works/${id}`, headers })).json().metadata, afterRebuild);
  } finally { await app.close(); await rm(f.dataDir, { recursive: true, force: true }); }
});


test('unchanged metadata preserves file timestamps and startup excludes obsolete inferred works', async () => {
  const f = await fixture(); let app = f.app;
  try {
    await app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: metadata() });
    const [folder] = await readdir(join(f.dataDir, 'contents/example'));
    const file = join(f.dataDir, 'contents/example', folder, 'novel.json');
    const before = fs.statSync(file).mtimeMs;
    await app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: metadata() });
    assert.equal(fs.statSync(file).mtimeMs, before);
    const obsolete = { ...metadata(), identity: { pluginId: 'example', novelPath: 'norea-folder:old' }, chapters: [], updatedAt: 1 };
    await writeFile(file, JSON.stringify(obsolete));
    await app.close(); app = await buildApp({ dataDir: f.dataDir });
    assert.deepEqual((await app.inject('/api/v1/catalog/works')).json().items, []);
    assert.deepEqual((await app.inject('/api/v1/works')).json().items, []);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), obsolete);
  } finally { await app.close(); await rm(f.dataDir, { recursive: true, force: true }); }
});


test('uploads only normalized metadata and ignores extra source URLs and personal fields', async () => {
  const f = await fixture();
  try {
    const value = metadata();
    const payload = { ...value, updatedAt: 99, readingProgress: 8,
      novel: { ...value.novel, cover: 'https://unused.invalid/cover.jpg' },
      cover: { ...value.cover, sourceUrl: 'https://unused.invalid/cover.jpg' } };
    const uploaded = await f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload });
    assert.equal(uploaded.statusCode, 200, uploaded.body);
    assert.deepEqual(uploaded.json().metadata, value);
    const db = openDatabase(f.dataDir);
    const row = db.prepare('SELECT directory,entry FROM works WHERE id=?').get(id) as { directory: string; entry: string };
    assert.equal(row.entry.includes('unused.invalid'), false);
    assert.deepEqual(JSON.parse(await readFile(join(f.dataDir, row.directory, 'novel.json'), 'utf8')), value);
    assert.equal((await readdir(join(f.dataDir, row.directory))).includes('cover.json'), false);
    const response = await f.app.inject({ url: '/api/v1/works', headers: f.headers });
    assert.deepEqual(response.json().items[0].metadata, value);
    db.close();
  } finally { await f.close(); }
});

test('merges chapter catalogs without dropping stored titles or accepting malformed maps', async () => {
  const f = await fixture();
  try {
    const put = (chapters: unknown) => f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: { ...metadata(), chapters } });
    assert.equal((await put({ '1': 'Opening', '2': 'Second' })).statusCode, 200);
    const updated = await put({ '2': 'Corrected title', '2.5': 'Interlude' });
    assert.equal(updated.statusCode, 200, updated.body);
    const chapters = { '1': 'Opening', '2': 'Corrected title', '2.5': 'Interlude' };
    assert.deepEqual(updated.json().metadata.chapters, chapters);
    const [folder] = await readdir(join(f.dataDir, 'contents/example'));
    const file = join(f.dataDir, 'contents/example', folder, 'novel.json');
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).chapters, chapters);
    const modifiedAt = fs.statSync(file).mtimeMs;
    const unchanged = await put({});
    assert.equal(unchanged.json().sequence, updated.json().sequence);
    assert.equal(fs.statSync(file).mtimeMs, modifiedAt);
    for (const invalid of [[], { '01': 'Ambiguous number' }, { 'NaN': 'Invalid number' }, { '1': 12 }]) {
      assert.equal((await put(invalid)).statusCode, 400);
    }
    assert.deepEqual((await f.app.inject({ url: `/api/v1/works/${id}`, headers: f.headers })).json().metadata.chapters, chapters);
  } finally { await f.close(); }
});


test('cover uploads honor the declared target while reads can discover another local image', async () => {
  const f = await fixture();
  try {
    const put = (value: ReturnType<typeof metadata>) => f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers: f.headers, payload: value });
    const cover = (bytes: string) => f.app.inject({ method: 'PUT', url: `/api/v1/works/${id}/cover`, headers: { ...f.headers, 'content-type': 'image/png' }, payload: Buffer.from(bytes) });
    await put(metadata()); await cover('original png');
    const value = { ...metadata(), cover: { fileName: 'cover.webp', contentType: 'image/webp' } };
    await put(value);
    assert.equal((await f.app.inject({ url: `/api/v1/works/${id}`, headers: f.headers })).json().metadata.cover.fileName, 'cover.png');
    const uploaded = await cover('new webp');
    assert.equal(uploaded.statusCode, 200, uploaded.body);
    assert.equal(uploaded.json().metadata.cover.fileName, 'cover.webp');
    const fetched = await f.app.inject({ url: `/api/v1/works/${id}/cover`, headers: f.headers });
    assert.equal(fetched.rawPayload.toString(), 'new webp');
    assert.equal(fetched.headers['content-type'], 'image/webp');
  } finally { await f.close(); }
});

test('accepts canonical NovelStatus values and null while rejecting non-canonical work statuses', async () => {
  const f = await fixture();
  try {
    const base = metadata();
    for (const status of ['Completed', 'Ongoing', 'On Hiatus', 'Cancelled', null] as const) {
      const novelPath = `/books/status/${status ?? 'null'}`;
      const workId = digest(JSON.stringify(['example', novelPath]));
      const put = await f.app.inject({
        method: 'PUT',
        url: `/api/v1/works/${workId}`,
        headers: f.headers,
        payload: { ...base, identity: { pluginId: 'example', novelId: `Book-${status ?? 'null'}`, novelPath }, novel: { ...base.novel, status } },
      });
      assert.equal(put.statusCode, 200, `Expected 200 for status=${String(status)}: ${put.body}`);
      const get = await f.app.inject({ url: `/api/v1/works/${workId}`, headers: f.headers });
      assert.equal(get.statusCode, 200, get.body);
      assert.equal(get.json().metadata.novel.status, status);
    }

    for (const invalidStatus of ['Unknown', 'Licensed', 'Publishing Finished', 'ongoing', 'completed', '완결', '연재중', '휴재', '', 'Unknown Status']) {
      const workId = digest(JSON.stringify(['example', `/books/invalid/${invalidStatus}`]));
      const put = await f.app.inject({
        method: 'PUT',
        url: `/api/v1/works/${workId}`,
        headers: f.headers,
        payload: { ...base, identity: { pluginId: 'example', novelId: `Invalid-${invalidStatus}`, novelPath: `/books/invalid/${invalidStatus}` }, novel: { ...base.novel, status: invalidStatus } },
      });
      assert.equal(put.statusCode, 400, `Expected 400 for invalid status=${JSON.stringify(invalidStatus)}: ${put.body}`);
      assert.match(put.body, /work metadata: invalid novel status/);
    }
  } finally { await f.close(); }
});

test('migrates stored work, chapters, overrides, and reading state when a source changes novelPath for the same novelId', async () => {
  const f = await fixture();
  try {
    const oldNovelPath = '/old-work-slug';
    const newNovelPath = '/new-work-slug';
    const oldId = digest(JSON.stringify(['example', oldNovelPath]));
    const newId = digest(JSON.stringify(['example', newNovelPath]));
    const base = metadata();
    const initial = {
      ...base,
      identity: { pluginId: 'example', novelId: '6393', novelPath: oldNovelPath },
      novel: { ...base.novel, name: 'Original Title' },
      chapters: { '1': 'Episode 1', '2': 'Episode 2' },
    };
    assert.equal((await f.app.inject({ method: 'PUT', url: `/api/v1/works/${oldId}`, headers: f.headers, payload: initial })).statusCode, 200);
    assert.equal((await f.app.inject({
      method: 'PUT', url: `/api/v1/works/${oldId}/cover`,
      headers: { ...f.headers, 'content-type': 'image/png' }, payload: Buffer.from('cover-bytes'),
    })).statusCode, 200);

    const uploadChapter = async (chapterPath: string, chapterNumber: string, position: number, html: string) => {
      const form = new FormData();
      form.append('metadata', JSON.stringify({
        packageVersion: 1, layout: 'chapter-files',
        identity: { pluginId: 'example', novelId: '6393', novelPath: oldNovelPath, chapterPath },
        novel: { name: 'Original Title', isLocal: false },
        chapter: { name: `Episode ${chapterNumber}`, chapterNumber, position, page: '1', contentType: 'html' },
        bodyPath: 'content.html',
        files: [{ path: 'content.html', size: Buffer.byteLength(html), modifiedAt: 1 }],
      }));
      form.append('content.html', new Blob([html]), 'content.html');
      const request = new Request('http://localhost', { method: 'POST', body: form });
      const res = await f.app.inject({
        method: 'POST', url: '/api/v1/chapter-files',
        headers: { ...f.headers, 'content-type': request.headers.get('content-type')! },
        payload: Buffer.from(await request.arrayBuffer()),
      });
      assert.equal(res.statusCode, 200, res.body);
    };
    await uploadChapter(`${oldNovelPath}/6393-ep-1`, '1', 1, '<p>chapter one</p>');
    await uploadChapter(`${oldNovelPath}/6393-ep-2`, '2', 2, '<p>chapter two</p>');

    const overridePut = await f.app.inject({
      method: 'PUT',
      url: `/api/v1/works/${oldId}/override`,
      headers: f.headers,
      payload: {
        schemaVersion: 1,
        identity: initial.identity,
        fields: { name: { value: 'Custom Title', updatedAt: 100 } },
      },
    });
    assert.equal(overridePut.statusCode, 200, overridePut.body);

    const syncKey = 'a'.repeat(64);
    const readingMerge = await f.app.inject({
      method: 'POST',
      url: '/api/v1/reading-state/merge',
      headers: f.headers,
      payload: {
        syncKey,
        entries: [{
          pluginId: 'example',
          sourceNovelId: '6393',
          novelPath: oldNovelPath,
          chapterPath: `${oldNovelPath}/6393-ep-1`,
          chapterNumber: '1',
          page: '1',
          unread: false,
          progress: 100,
          bookmark: true,
          readAt: 1700000000,
        }],
      },
    });
    assert.equal(readingMerge.statusCode, 200, readingMerge.body);

    const migratedPayload = {
      ...initial,
      identity: { pluginId: 'example', novelId: '6393', novelPath: newNovelPath },
      novel: { ...initial.novel, name: 'Merged Title' },
      chapters: { '1': 'Episode 1', '2': 'Episode 2', '3': 'Episode 3' },
    };
    const migrated = await f.app.inject({
      method: 'PUT', url: `/api/v1/works/${newId}`, headers: f.headers, payload: migratedPayload,
    });
    assert.equal(migrated.statusCode, 200, migrated.body);
    assert.equal(migrated.json().id, newId);
    assert.equal(migrated.json().hasCover, true);
    assert.equal(migrated.json().metadata.identity.novelPath, newNovelPath);
    assert.deepEqual(migrated.json().metadata.chapters, { '1': 'Episode 1', '2': 'Episode 2', '3': 'Episode 3' });

    assert.equal((await f.app.inject({ url: `/api/v1/works/${oldId}`, headers: f.headers })).statusCode, 404);
    assert.equal((await f.app.inject({ url: `/api/v1/works/${newId}/cover`, headers: f.headers })).rawPayload.toString(), 'cover-bytes');

    const ch1 = await f.app.inject({
      url: `/api/v1/catalog/chapter?${new URLSearchParams({ pluginId: 'example', novelPath: newNovelPath, chapterPath: `${newNovelPath}/6393-ep-1` })}`,
      headers: f.headers,
    });
    assert.equal(ch1.statusCode, 200, ch1.body);
    assert.equal(ch1.json().manifest.identity.novelPath, newNovelPath);
    assert.equal(ch1.json().manifest.identity.chapterPath, `${newNovelPath}/6393-ep-1`);

    const ch2 = await f.app.inject({
      url: `/api/v1/catalog/chapter?${new URLSearchParams({ pluginId: 'example', novelPath: newNovelPath, chapterPath: `${newNovelPath}/6393-ep-2` })}`,
      headers: f.headers,
    });
    assert.equal(ch2.statusCode, 200, ch2.body);
    assert.equal(await readFile(join(f.dataDir, 'contents/example/6393/1/content.html'), 'utf8'), '<p>chapter one</p>');
    assert.equal(await readFile(join(f.dataDir, 'contents/example/6393/2/content.html'), 'utf8'), '<p>chapter two</p>');

    const migratedOverride = await f.app.inject({ url: `/api/v1/works/${newId}/override`, headers: f.headers });
    assert.equal(migratedOverride.statusCode, 200, migratedOverride.body);
    assert.equal(migratedOverride.json().override.identity.novelPath, newNovelPath);
    assert.equal(migratedOverride.json().override.fields.name.value, 'Custom Title');
    assert.equal(JSON.parse(await readFile(join(f.dataDir, 'contents/example/6393/override.json'), 'utf8')).identity.novelPath, newNovelPath);

    const readingRead = await f.app.inject({
      method: 'POST', url: '/api/v1/reading-state/read', headers: f.headers, payload: { syncKey },
    });
    assert.equal(readingRead.statusCode, 200, readingRead.body);
    assert.equal(readingRead.json().entries.length, 1);
    assert.equal(readingRead.json().entries[0].novelPath, newNovelPath);
    assert.equal(readingRead.json().entries[0].chapterPath, `${newNovelPath}/6393-ep-1`);

    // Restarting the server preserves the migrated work, chapters, and override.
    await f.app.close();
    const restarted = await buildApp({ dataDir: f.dataDir, anonymousRead: false });
    try {
      assert.equal((await restarted.inject({ url: `/api/v1/works/${oldId}`, headers: f.headers })).statusCode, 404);
      const afterRestartWork = await restarted.inject({ url: `/api/v1/works/${newId}`, headers: f.headers });
      assert.equal(afterRestartWork.statusCode, 200, afterRestartWork.body);
      const afterRestartCh1 = await restarted.inject({
        url: `/api/v1/catalog/chapter?${new URLSearchParams({ pluginId: 'example', novelPath: newNovelPath, chapterPath: `${newNovelPath}/6393-ep-1` })}`,
        headers: f.headers,
      });
      assert.equal(afterRestartCh1.statusCode, 200, afterRestartCh1.body);
      const afterRestartOverride = await restarted.inject({ url: `/api/v1/works/${newId}/override`, headers: f.headers });
      assert.equal(afterRestartOverride.statusCode, 200, afterRestartOverride.body);
      assert.equal(afterRestartOverride.json().override.fields.name.value, 'Custom Title');
    } finally {
      await restarted.close();
    }
  } finally { await f.close(); }
});
