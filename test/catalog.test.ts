import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildApp } from '../src/app.ts';
import { openDatabase } from '../src/db.ts';
import { defaultLimits, digest } from '../src/packages.ts';
import { scanFolder } from '../src/folder-indexer.ts';
import type { PackageManifest } from '../src/packages.ts';
import type { NovelMetadataV1 } from '../src/works.ts';
import { consoleHeaders, deviceHeaders } from './access.ts';

function metadata(pluginId: string, name: string): NovelMetadataV1 {
  return { schemaVersion: 1, identity: { pluginId, novelId: name, novelPath: `/books/${name}` }, novel: { name, author: 'Writer', artist: null, summary: 'Summary', status: null, rating: null, genres: null, isLocal: false }, cover: null, chapters: {} };
}
async function fixture(anonymousRead = true) {
  await mkdir('.tmp', { recursive: true });
  const dataDir = await mkdtemp(resolve('.tmp/catalog-'));
  const app = await buildApp({ dataDir, anonymousRead });
  const headers = await deviceHeaders(app);
  const putWork = async (value: NovelMetadataV1) => {
    const id = digest(JSON.stringify([value.identity.pluginId, value.identity.novelPath]));
    const response = await app.inject({ method: 'PUT', url: `/api/v1/works/${id}`, headers, payload: value });
    assert.equal(response.statusCode, 200, response.body); return response.json();
  };
  const putChapter = async (work: NovelMetadataV1, path: string, position: number, chapterNumber = String(position)) => {
    const id = digest(JSON.stringify([work.identity.pluginId, work.identity.novelPath]));
    if ((await app.inject({ url: `/api/v1/works/${id}`, headers })).statusCode === 404) await putWork(work);
    const bytes = Buffer.from('Chapter content');
    const manifest: PackageManifest = { packageVersion: 1, layout: 'chapter-files', identity: { ...work.identity, chapterPath: path }, novel: { name: work.novel.name, isLocal: work.novel.isLocal }, chapter: { name: path, position, chapterNumber, contentType: 'html', page: '1' }, bodyPath: 'content.html', files: [{ path: 'content.html', size: bytes.length, modifiedAt: 1 }] };
    const form = new FormData();
    form.append('metadata', JSON.stringify(manifest));
    form.append('content.html', new Blob([bytes]), 'content.html');
    const request = new Request('http://localhost', { method: 'POST', body: form });
    const response = await app.inject({ method: 'POST', url: '/api/v1/chapter-files', headers: { ...headers, 'content-type': request.headers.get('content-type')! }, payload: Buffer.from(await request.arrayBuffer()) });
    assert.equal(response.statusCode, 200, response.body); return response.json();
  };
  return { app, dataDir, headers, putWork, putChapter, close: async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); } };
}

test('repackages legacy chapter changes into fewer SQLite pages while preserving cursors and availability', async () => {
  await mkdir('.tmp', { recursive: true });
  const dataDir = await mkdtemp(resolve('.tmp/catalog-compaction-'));
  const tableBytes = (db: DatabaseSync) => Number(db.prepare("SELECT sum(pgsize) AS bytes FROM dbstat WHERE name='catalog_changes'").get()?.bytes);
  try {
    const original = openDatabase(dataDir);
    const identity = { pluginId: 'source', novelId: 'book', novelPath: '/book', chapterPath: '/chapter' };
    let before: number;
    try {
      original.exec("DELETE FROM admin_settings WHERE key LIKE 'migration:%catalog-log%'; BEGIN");
      const insert = original.prepare('INSERT INTO catalog_changes(sequence,chapter_id,entry) VALUES(?,?,?)');
      for (let sequence = 1; sequence <= 601; sequence++) {
        const id = 'chapter-' + sequence;
        insert.run(sequence, id, JSON.stringify({ id, sequence, revision: 'old', complete: sequence % 2 === 0, deleted: sequence % 2 !== 0,
          manifest: { identity, novel: { summary: 'a'.repeat(800) } } }));
      }
      original.exec('DELETE FROM catalog_changes WHERE sequence=601; COMMIT');
      before = tableBytes(original);
    } finally { original.close(); }
    const migrated = openDatabase(dataDir);
    try {
      assert.ok(tableBytes(migrated) < before / 2);
      const last = migrated.prepare('SELECT sequence,entry FROM catalog_changes ORDER BY sequence DESC LIMIT 1').get()!;
      assert.equal(last.sequence, 600);
      assert.deepEqual(JSON.parse(last.entry as string), { id: 'chapter-600', sequence: 600, manifest: { identity }, complete: true, deleted: false });
      assert.equal(migrated.prepare('SELECT count(*) AS n FROM catalog_changes').get()?.n, 600);
      assert.equal(Number(migrated.prepare('INSERT INTO catalog_changes(chapter_id,entry) VALUES(?,?)').run('next', '{}').lastInsertRowid), 602);
    } finally { migrated.close(); }
  } finally { await rm(dataDir, { recursive: true, force: true }); }
});

test('backs up the complete chapter catalog and shows missing server files without making them downloadable', async () => {
  const f = await fixture();
  try {
    const work = { ...metadata('source-a', 'Catalog work'), chapters: { '1': 'Opening: exact title?', '2': 'Missing body', '3': 'Latest chapter' } };
    const stored = await f.putWork(work);
    const uploaded = await f.putChapter(work, '/chapter/one', 1);
    assert.deepEqual((await f.app.inject(`/api/v1/works/${stored.id}`)).json().metadata.chapters, work.chapters);
    const headers = await consoleHeaders(f.app, f.dataDir);
    const summaries = (await f.app.inject({ url: '/api/v1/admin/works', headers })).json();
    assert.equal(summaries.items[0].chapterCount, 3);
    assert.equal(summaries.items[0].downloadedChapters, 1);
    assert.equal(Object.hasOwn(summaries.items[0].metadata, 'chapters'), false);
    const list = async (query = '') => (await f.app.inject({ url: `/api/v1/admin/works/${stored.id}/chapters${query}`, headers })).json();
    const page = await list('?limit=2');
    assert.equal(page.total, 3); assert.equal(page.hasMore, true);
    assert.deepEqual(page.items.map((item: { name: string; entry: unknown }) => [item.name, item.entry !== null]), [['Opening: exact title?', true], ['Missing body', false]]);
    assert.deepEqual(Object.keys(page.items[0].entry).sort(), ['complete', 'fileBytes', 'id']);
    assert.equal((await f.app.inject(`/api/v1/catalog/works/${stored.id}/chapters`)).json().items[0].name, work.chapters['1']);
    assert.equal((await list('?search=Missing')).total, 1);
    assert.equal((await f.app.inject({ method: 'DELETE', url: `/api/v1/chapters/${uploaded.id}`, headers: f.headers })).statusCode, 200);
    assert.equal((await list()).items[0].entry, null);
    assert.deepEqual((await f.app.inject(`/api/v1/works/${stored.id}`)).json().metadata.chapters, work.chapters);
    assert.equal((await f.app.inject(`/api/v1/catalog/works/${stored.id}/chapters`)).json().total, 0);
  } finally { await f.close(); }
});

test('browses current work summaries with bounded pages, literal search and source counts', async () => {
  const f = await fixture();
  try {
    const a = metadata('source-a', 'Alpha'); const b = metadata('source-b', 'Beta'); const c = metadata('source-a', 'Gamma%');
    const first = await f.putWork(a); await f.putWork(b); await f.putWork(c);
    await f.putWork({ ...a, novel: { ...a.novel, summary: 'Updated' } });
    await f.putChapter(a, '/chapter/one', 1);
    const response = await f.app.inject('/api/v1/catalog/works?limit=2');
    assert.equal(response.statusCode, 200, response.body);
    const page = response.json(); assert.equal(page.total, 3); assert.equal(page.hasMore, true);
    assert.deepEqual(page.items.map((item: { novel: { name: string } }) => item.novel.name), ['Alpha', 'Beta']);
    assert.equal(page.items[0].chapterCount, 1); assert.equal(page.items[1].chapterCount, 0);
    assert.ok(page.items[0].sequence > first.sequence); assert.equal(page.items[0].novel.summary, 'Updated');
    assert.deepEqual(Object.keys(page.items[0]).sort(), ['chapterCount', 'hasCover', 'id', 'identity', 'novel', 'sequence']);
    const next = (await f.app.inject('/api/v1/catalog/works?offset=2&limit=2')).json();
    assert.equal(next.items[0].novel.name, 'Gamma%'); assert.equal(next.hasMore, false);
    assert.deepEqual((await f.app.inject('/api/v1/catalog/works?offset=99')).json(), { items: [], total: 3, hasMore: false });
    const filtered = (await f.app.inject('/api/v1/catalog/works?source=source-a&q=ALP')).json();
    assert.equal(filtered.total, 1); assert.equal(filtered.items[0].id, first.id);
    assert.equal((await f.app.inject('/api/v1/catalog/works?q=%25')).json().total, 1);
    assert.equal((await f.app.inject('/api/v1/catalog/works?source=missing')).json().total, 0);
    assert.deepEqual((await f.app.inject('/api/v1/catalog/sources')).json(), { items: [{ id: 'source-a', workCount: 2 }, { id: 'source-b', workCount: 1 }] });
    const [directory] = await readdir(join(f.dataDir, 'contents', 'source-a'));
    await writeFile(join(f.dataDir, 'contents', 'source-a', directory, 'novel.json'), '{broken');
    const db = new DatabaseSync(join(f.dataDir, 'metadata.sqlite'));
    try { db.exec("UPDATE work_changes SET entry='{broken'; UPDATE catalog_changes SET entry='{broken'"); } finally { db.close(); }
    assert.equal((await f.app.inject('/api/v1/catalog/works')).statusCode, 200);
    assert.equal((await f.app.inject('/api/v1/catalog/sources')).statusCode, 200);
    assert.equal((await f.app.inject(`/api/v1/catalog/works/${first.id}/chapters`)).statusCode, 200);
  } finally { await f.close(); }
});

test('pages live chapters by position and id and resolves exact identities without deleted entries', async () => {
  const f = await fixture();
  try {
    const work = metadata('source-a', 'Alpha'); const stored = await f.putWork(work);
    const last = await f.putChapter(work, '/chapter/last?x=1&y=2', 8);
    const first = await f.putChapter(work, '/chapter/first', 1); const tied = await f.putChapter(work, '/chapter/tied', 1, '2');
    const ordered = [first, tied].sort((a, b) => a.id.localeCompare(b.id));
    const summarize = (entry: typeof first) => ({ id: entry.id, chapterPath: entry.manifest.identity.chapterPath, position: entry.manifest.chapter.position, name: entry.manifest.chapter.name, chapterNumber: entry.manifest.chapter.chapterNumber, page: entry.manifest.chapter.page, contentType: entry.manifest.chapter.contentType, complete: true });
    const page = (await f.app.inject(`/api/v1/catalog/works/${stored.id}/chapters?limit=1`)).json();
    assert.deepEqual(page, { items: [summarize(ordered[0])], total: 3, hasMore: true });
    assert.deepEqual((await f.app.inject(`/api/v1/catalog/works/${stored.id}/chapters?offset=1&limit=2`)).json(), { items: [summarize(ordered[1]), summarize(last)], total: 3, hasMore: false });
    const query = new URLSearchParams({ ...work.identity, chapterPath: last.manifest.identity.chapterPath });
    assert.deepEqual((await f.app.inject(`/api/v1/catalog/chapter?${query}`)).json(), last);
    assert.equal((await f.app.inject({ method: 'DELETE', url: `/api/v1/chapters/${last.id}`, headers: f.headers })).statusCode, 200);
    assert.equal((await f.app.inject(`/api/v1/catalog/chapter?${query}`)).statusCode, 404);
    const live = (await f.app.inject(`/api/v1/catalog/works/${stored.id}/chapters`)).json();
    assert.equal(live.total, 2); assert.deepEqual(live.items, ordered.map(summarize));
    assert.equal((await f.app.inject('/api/v1/catalog/works')).json().items[0].chapterCount, 2);
    assert.equal((await f.app.inject({ method: 'POST', url: `/api/v1/chapters/${last.id}/restore`, headers: f.headers })).statusCode, 200);
    assert.equal((await f.app.inject(`/api/v1/catalog/chapter?${query}`)).json().deleted, false);
    assert.equal((await f.app.inject(`/api/v1/catalog/works/${'f'.repeat(64)}/chapters`)).statusCode, 404);
    const empty = await f.putWork(metadata('source-a', 'Empty'));
    assert.deepEqual((await f.app.inject(`/api/v1/catalog/works/${empty.id}/chapters`)).json(), { items: [], total: 0, hasMore: false });
  } finally { await f.close(); }
});

test('resolves folder chapters only within the exact canonical work', async () => {
  const f = await fixture();
  try {
    const work = metadata('source-a', 'A work');
    const stored = await f.putChapter(work, 'norea-folder:7', 7);
    const query = new URLSearchParams({ ...work.identity, chapterPath: '/chapter/seven', chapterNumber: '7' });
    const lookup = () => f.app.inject(`/api/v1/catalog/chapter?${query}`);
    assert.deepEqual((await lookup()).json(), stored);
    query.set('novelPath', '/different'); assert.equal((await lookup()).statusCode, 404);
    query.set('novelPath', work.identity.novelPath);
    const exact = await f.putChapter(work, '/chapter/seven', 8);
    assert.deepEqual((await lookup()).json(), exact);
    await f.app.inject({ method: 'DELETE', url: `/api/v1/chapters/${exact.id}`, headers: f.headers });
    assert.equal((await lookup()).statusCode, 404);
    const other = metadata('source-a', 'Another work');
    const original = await f.putChapter(other, '/original/chapter', 3);
    const reverse = new URLSearchParams({ ...other.identity, chapterPath: 'norea-folder:3', chapterNumber: '3' });
    assert.deepEqual((await f.app.inject(`/api/v1/catalog/chapter?${reverse}`)).json(), original);
    reverse.set('chapterNumber', '03');
    assert.deepEqual((await f.app.inject(`/api/v1/catalog/chapter?${reverse}`)).json(), original);
    reverse.set('chapterNumber', '3.0');
    assert.deepEqual((await f.app.inject(`/api/v1/catalog/chapter?${reverse}`)).json(), original);
    const db = openDatabase(f.dataDir);
    try {
      db.prepare("UPDATE chapters SET entry=json_set(entry,'$.manifest.chapter.chapterNumber','03') WHERE id=?").run(original.id);
    } finally { db.close(); }
    reverse.set('chapterNumber', '3');
    assert.equal((await f.app.inject(`/api/v1/catalog/chapter?${reverse}`)).json().id, original.id);
  } finally { await f.close(); }
});

test('keeps different local files separate when their chapter numbers match', async () => {
  const f = await fixture();
  try {
    const work = metadata('local', 'local');
    work.identity = { pluginId: 'local', novelId: 'local', novelPath: 'local' };
    work.novel.isLocal = true;
    const directory = join(f.dataDir, 'contents/local/local');
    await mkdir(join(directory, '1'), { recursive: true });
    await writeFile(join(directory, 'novel.json'), JSON.stringify(work));
    await writeFile(join(directory, '1/content.html'), '<p>Chapter content</p>');
    let storedId = '';
    let storedPath = '';
    const db = openDatabase(f.dataDir);
    try {
      const scanned = await scanFolder({ db, dataDir: f.dataDir, limits: defaultLimits });
      assert.equal(scanned.skipped, 0);
      const row = db.prepare("SELECT id, entry FROM chapters WHERE json_extract(entry,'$.manifest.identity.pluginId')='local'").get() as { id: string; entry: string };
      storedId = row.id;
      storedPath = (JSON.parse(row.entry) as { manifest: PackageManifest }).manifest.identity.chapterPath;
    } finally { db.close(); }
    const query = new URLSearchParams({ ...work.identity, chapterPath: 'local:markdown:different/chapter-0001', chapterNumber: '1' });
    assert.equal((await f.app.inject(`/api/v1/catalog/chapter?${query}`)).statusCode, 404);
    query.set('includeUnavailable', 'true');
    assert.equal((await f.app.inject(`/api/v1/catalog/chapter?${query}`)).statusCode, 404);
    query.set('chapterPath', storedPath);
    assert.equal((await f.app.inject(`/api/v1/catalog/chapter?${query}`)).json().id, storedId);
  } finally { await f.close(); }
});

test('invalid scanned chapters leave available pages and return after repair with the same identity', async () => {
  const f = await fixture();
  try {
    const work = metadata('source-a', 'Alpha'); const savedWork = await f.putWork(work);
    const chapter = await f.putChapter(work, '/chapter/one', 1);
    const db = openDatabase(f.dataDir);
    try {
      const row = db.prepare('SELECT directory FROM chapters WHERE id=?').get(chapter.id) as { directory: string };
      const temporary = join(f.dataDir, row.directory, 'content.html.part'); await writeFile(temporary, 'partial');
      const invalid = await scanFolder({ db, dataDir: f.dataDir, limits: defaultLimits, full: true });
      assert.equal(invalid.skipped, 1);
      assert.equal((await f.app.inject('/api/v1/catalog/works')).json().items[0].chapterCount, 0);
      assert.deepEqual((await f.app.inject(`/api/v1/catalog/works/${savedWork.id}/chapters`)).json(), { items: [], total: 0, hasMore: false });
      const query = new URLSearchParams(chapter.manifest.identity);
      assert.equal((await f.app.inject(`/api/v1/catalog/chapter?${query}`)).statusCode, 404);
      assert.equal((await f.app.inject(`/api/v1/catalog/chapter?${query}&includeUnavailable=true`)).json().id, chapter.id);
      query.set('chapterPath', 'norea-folder:1'); query.set('chapterNumber', '1');
      assert.equal((await f.app.inject(`/api/v1/catalog/chapter?${query}`)).statusCode, 404);
      assert.equal((await f.app.inject(`/api/v1/catalog/chapter?${query}&includeUnavailable=true`)).json().id, chapter.id);
      assert.equal((db.prepare('SELECT count(*) AS n FROM chapter_tombstones').get() as { n: number }).n, 0);
      await rm(temporary);
      const repaired = await scanFolder({ db, dataDir: f.dataDir, limits: defaultLimits });
      assert.equal(repaired.registered, 1);
      assert.equal((await f.app.inject('/api/v1/catalog/works')).json().items[0].chapterCount, 1);
      assert.equal((await f.app.inject(`/api/v1/catalog/works/${savedWork.id}/chapters`)).json().items[0].id, chapter.id);
      assert.deepEqual((await f.app.inject(`/api/v1/catalog/chapter?${query}`)).json().manifest.identity, chapter.manifest.identity);
      assert.equal((db.prepare('SELECT count(*) AS n FROM chapters').get() as { n: number }).n, 1);
    } finally { db.close(); }
  } finally { await f.close(); }
});

test('catalog reads follow anonymous, invalid-key and blocked-device policies and expose schemas', async () => {
  const f = await fixture(false);
  try {
    const work = metadata('source-a', 'Alpha'); const stored = await f.putWork(work);
    await f.putChapter(work, '/chapter/one', 1);
    const query = new URLSearchParams({ ...work.identity, chapterPath: '/chapter/one' });
    const routes = ['/api/v1/catalog/changes', '/api/v1/catalog/works', '/api/v1/catalog/sources', '/api/v1/catalog/filters', `/api/v1/catalog/works/${stored.id}/chapters`, `/api/v1/catalog/chapter?${query}`];
    for (const url of routes) {
      assert.equal((await f.app.inject(url)).statusCode, 401);
      assert.equal((await f.app.inject({ url, headers: f.headers })).statusCode, 200);
      assert.equal((await f.app.inject({ url, headers: { authorization: 'Bearer invalid' } })).statusCode, 401);
    }
    const admin = await consoleHeaders(f.app, f.dataDir);
    await f.app.inject({ method: 'PATCH', url: '/api/v1/admin/settings', headers: admin, payload: { anonymousRead: true } });
    const device = (await f.app.inject({ url: '/api/v1/admin/devices', headers: admin })).json().items[0];
    await f.app.inject({ method: 'PATCH', url: `/api/v1/admin/devices/${device.id}`, headers: admin, payload: { blocked: true } });
    for (const url of routes) {
      assert.equal((await f.app.inject(url)).statusCode, 200);
      assert.equal((await f.app.inject({ url, headers: f.headers })).statusCode, 403);
    }
    for (const suffix of ['limit=0', 'limit=101', 'offset=-1', 'offset=9007199254740992', 'offset=1.5', `q=${'a'.repeat(501)}`]) assert.equal((await f.app.inject(`/api/v1/catalog/works?${suffix}`)).statusCode, 400, suffix);
    for (const suffix of ['limit=0', 'limit=101', 'offset=-1']) assert.equal((await f.app.inject(`/api/v1/catalog/works/${stored.id}/chapters?${suffix}`)).statusCode, 400, suffix);
    assert.equal((await f.app.inject('/api/v1/catalog/chapter?pluginId=source-a')).statusCode, 400);
    const schema = (await f.app.inject('/api/v1/openapi.json')).json();
    const chapterSummary = schema.paths['/api/v1/catalog/works/{id}/chapters'].get.responses['200'].content['application/json'].schema.properties.items.items;
    assert.equal(chapterSummary.properties.complete.type, 'boolean');
    assert.ok(chapterSummary.required.includes('complete'));
    for (const path of ['/api/v1/catalog/changes', '/api/v1/catalog/works', '/api/v1/catalog/sources', '/api/v1/catalog/filters', '/api/v1/catalog/works/{id}/chapters', '/api/v1/catalog/chapter']) assert.ok(schema.paths[path].get.responses['200'].content['application/json'].schema);
  } finally { await f.close(); }
});

test('incremental availability pages preserve ordered deletions and restores without file inventories', async () => {
  const f = await fixture();
  try {
    const work = metadata('source-a', 'Alpha');
    const first = await f.putChapter(work, '/chapter/one', 1);
    const second = await f.putChapter(work, '/chapter/two', 2);
    const deletion = await f.app.inject({ method: 'DELETE', url: `/api/v1/chapters/${first.id}`, headers: f.headers });
    assert.equal(deletion.statusCode, 200, deletion.body);
    const restore = await f.app.inject({ method: 'POST', url: `/api/v1/chapters/${first.id}/restore`, headers: f.headers });
    assert.equal(restore.statusCode, 200, restore.body);
    const summarize = (entry: typeof first) => ({ identity: entry.manifest.identity, complete: entry.complete, deleted: entry.deleted, sequence: entry.sequence });
    const page = await f.app.inject('/api/v1/catalog/changes?limit=2');
    assert.equal(page.statusCode, 200, page.body);
    assert.deepEqual(page.json(), { items: [summarize(first), summarize(second)], cursor: second.sequence, hasMore: true });
    const next = await f.app.inject(`/api/v1/catalog/changes?after=${second.sequence}&limit=2`);
    assert.deepEqual(next.json(), { items: [summarize(deletion.json()), summarize(restore.json())], cursor: restore.json().sequence, hasMore: false });
    assert.deepEqual((await f.app.inject(`/api/v1/catalog/changes?after=${restore.json().sequence}`)).json(), { items: [], cursor: restore.json().sequence, hasMore: false });
    assert.deepEqual((await f.app.inject('/api/v1/catalog/changes?after=999999')).json(), { items: [], cursor: 999999, hasMore: false });
    const db = new DatabaseSync(join(f.dataDir, 'metadata.sqlite'));
    try {
      db.prepare("UPDATE catalog_changes SET entry=json_set(entry,'$.manifest.novel.summary',?)").run('A long work summary. '.repeat(1000));
    } finally { db.close(); }
    const lightweight = await f.app.inject('/api/v1/catalog/changes');
    assert.ok(lightweight.rawPayload.length < 2000, lightweight.rawPayload.length.toString());
    assert.deepEqual(lightweight.json().items, [first, second, deletion.json(), restore.json()].map(summarize));
    for (const suffix of ['after=-1', 'after=1.5', 'after=9007199254740992', 'limit=0', 'limit=101']) assert.equal((await f.app.inject(`/api/v1/catalog/changes?${suffix}`)).statusCode, 400, suffix);
  } finally { await f.close(); }
});

test('default work pages stay bounded and the current schema provides browsing indexes', async () => {
  const f = await fixture();
  try {
    for (let i = 0; i < 42; i++) await f.putWork(metadata('source', `Book ${String(i).padStart(2, '0')}`));
    const page = (await f.app.inject('/api/v1/catalog/works')).json();
    assert.equal(page.items.length, 40); assert.equal(page.total, 42); assert.equal(page.hasMore, true);
    assert.deepEqual((await f.app.inject('/api/v1/catalog/works?offset=40')).json().items.map((item: { novel: { name: string } }) => item.novel.name), ['Book 40', 'Book 41']);
    const db = openDatabase(f.dataDir);
    try {
      const plans = [
        ["SELECT id FROM works ORDER BY json_extract(entry,'$.metadata.novel.name'),id LIMIT 40", 'works_catalog_name'],
        ["SELECT id FROM works WHERE json_extract(entry,'$.metadata.identity.pluginId')='source' ORDER BY json_extract(entry,'$.metadata.novel.name'),id LIMIT 40", 'works_catalog_source'],
        ["SELECT json_extract(entry,'$.metadata.identity.pluginId'),COUNT(*) FROM works GROUP BY json_extract(entry,'$.metadata.identity.pluginId')", 'works_catalog_source'],
        ["SELECT entry FROM chapters WHERE work_id='work' AND deleted_at IS NULL AND path IS NOT NULL ORDER BY json_extract(entry,'$.manifest.chapter.position'),id LIMIT 100", 'chapters_catalog_work'],
        ["SELECT COUNT(*) FROM chapters WHERE work_id='work' AND deleted_at IS NULL AND path IS NOT NULL", 'chapters_catalog_work'],
      ];
      for (const [sql, index] of plans) {
        const details = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map(row => row.detail).join('\n');
        assert.ok(details.includes(index), details); assert.ok(!details.includes('TEMP B-TREE'), details);
      }
      assert.equal((db.prepare('SELECT COUNT(*) AS n FROM works').get() as { n: number }).n, 42);
    } finally { db.close(); }
  } finally { await f.close(); }
});

test('filters catalog works and facets by canonical status, user categories, uncategorized, and tags', async () => {
  const f = await fixture(true);
  try {
    const mk = (pluginId: string, name: string, status: NovelMetadataV1['novel']['status'], genres: string | null): NovelMetadataV1 => ({
      ...metadata(pluginId, name),
      novel: { ...metadata(pluginId, name).novel, status, genres },
    });
    const alpha = mk('source-a', 'Alpha', 'Ongoing', 'Fantasy, Action, #Magic');
    const beta = mk('source-a', 'Beta', 'Completed', 'Fantasy | Drama');
    const gamma = mk('source-b', 'Gamma', 'On Hiatus', 'Drama, Sci-Fi');
    const delta = mk('source-b', 'Delta', 'Cancelled', null);
    const epsilon = mk('source-b', 'Epsilon', null, 'Action');
    for (const work of [alpha, beta, gamma, delta, epsilon]) await f.putWork(work);

    // Override Delta's genres to verify override genres participate in tag filtering and facets.
    const deltaId = digest(JSON.stringify([delta.identity.pluginId, delta.identity.novelPath]));
    const overrideRes = await f.app.inject({
      method: 'PUT',
      url: `/api/v1/works/${deltaId}/override`,
      headers: f.headers,
      payload: { schemaVersion: 1, identity: delta.identity, fields: { genres: { value: 'Fantasy, Mystery', updatedAt: 100 } } },
    });
    assert.equal(overrideRes.statusCode, 200, overrideRes.body);

    // Populate shared user-state categories & memberships (including a deleted category and an empty category).
    const workspace = (await f.app.inject({ url: '/api/v1/user-state', headers: f.headers })).json() as { workspaceId: string; epoch: string };
    const merge = async (operations: unknown[]) => {
      const response = await f.app.inject({
        method: 'POST',
        url: '/api/v1/user-state/merge',
        headers: f.headers,
        payload: { workspaceId: workspace.workspaceId, epoch: workspace.epoch, operations },
      });
      assert.equal(response.statusCode, 200, response.body);
      return response.json();
    };
    await merge([
      { operationId: 'cat-reading', entity: { kind: 'category', categoryId: 'cat-reading' }, baseRevision: 0, value: { name: 'Reading', sort: 0, deleted: false } },
      { operationId: 'cat-done', entity: { kind: 'category', categoryId: 'cat-done' }, baseRevision: 0, value: { name: 'Done', sort: 1, deleted: false } },
      { operationId: 'cat-empty', entity: { kind: 'category', categoryId: 'cat-empty' }, baseRevision: 0, value: { name: 'Empty', sort: 2, deleted: false } },
      { operationId: 'cat-deleted', entity: { kind: 'category', categoryId: 'cat-deleted' }, baseRevision: 0, value: { name: 'Deleted', sort: 3, deleted: false } },
    ]);
    await merge([
      { operationId: 'cat-alias', entity: { kind: 'category', categoryId: 'cat-reading-alias' }, baseRevision: 0, value: { name: 'Reading', sort: 0, deleted: false } },
      { operationId: 'm-alpha-id', entity: { kind: 'membership', work: { pluginId: 'source-a', sourceNovelId: 'Alpha', novelPath: '/books/Alpha', name: 'Alpha' }, categoryId: 'cat-reading' }, baseRevision: 0, value: { included: true } },
      { operationId: 'm-alpha-done', entity: { kind: 'membership', work: { pluginId: 'source-a', sourceNovelId: 'Alpha', novelPath: '/books/Alpha', name: 'Alpha' }, categoryId: 'cat-done' }, baseRevision: 0, value: { included: true } },
      { operationId: 'm-beta-path', entity: { kind: 'membership', work: { pluginId: 'source-a', sourceNovelId: null, novelPath: '/books/Beta', name: 'Beta' }, categoryId: 'cat-done' }, baseRevision: 0, value: { included: true } },
      { operationId: 'm-gamma-del', entity: { kind: 'membership', work: { pluginId: 'source-b', sourceNovelId: 'Gamma', novelPath: '/books/Gamma', name: 'Gamma' }, categoryId: 'cat-deleted' }, baseRevision: 0, value: { included: true } },
    ]);
    const deletedCategoryRecord = (await f.app.inject({ method: 'POST', url: '/api/v1/user-state/snapshot', headers: f.headers, payload: { workspaceId: workspace.workspaceId, epoch: workspace.epoch, limit: 100 } })).json()
      .records.find((record: { entity: { kind: string; categoryId?: string } }) => record.entity.kind === 'category' && record.entity.categoryId === 'cat-deleted');
    await merge([
      { operationId: 'cat-deleted-rm', entity: { kind: 'category', categoryId: 'cat-deleted' }, baseRevision: deletedCategoryRecord.revision, value: { name: 'Deleted', sort: 3, deleted: true } },
    ]);

    const workNames = async (query: string, auth = true) => {
      const response = await f.app.inject({ url: `/api/v1/catalog/works?${query}`, ...(auth ? { headers: f.headers } : {}) });
      assert.equal(response.statusCode, 200, response.body);
      const page = response.json();
      assert.equal(page.total, page.items.length);
      return page.items.map((item: { novel: { name: string } }) => item.novel.name);
    };

    // Unfiltered authenticated facets.
    const allFilters = (await f.app.inject({ url: '/api/v1/catalog/filters', headers: f.headers })).json();
    assert.deepEqual(allFilters.sources, [{ id: 'source-a', workCount: 2 }, { id: 'source-b', workCount: 3 }]);
    assert.deepEqual(allFilters.statuses, [
      { status: 'Ongoing', workCount: 2 },
      { status: 'Completed', workCount: 1 },
      { status: 'Cancelled', workCount: 1 },
      { status: 'On Hiatus', workCount: 1 },
    ]);
    assert.deepEqual(allFilters.categories, [
      { id: 'cat-reading', name: 'Reading', workCount: 1 },
      { id: 'cat-done', name: 'Done', workCount: 2 },
      { id: 'cat-empty', name: 'Empty', workCount: 0 },
    ]);
    assert.equal(allFilters.uncategorizedCount, 3);
    assert.deepEqual(allFilters.tags, [
      { tag: 'Fantasy', workCount: 3 },
      { tag: 'Action', workCount: 2 },
      { tag: 'Drama', workCount: 2 },
      { tag: 'Magic', workCount: 1 },
      { tag: 'Mystery', workCount: 1 },
      { tag: 'Sci-Fi', workCount: 1 },
    ]);

    // Anonymous facet read omits private categories, and anonymous category filter is rejected.
    const anonFilters = (await f.app.inject('/api/v1/catalog/filters')).json();
    assert.deepEqual(anonFilters.categories, []);
    assert.equal(anonFilters.uncategorizedCount, 0);
    assert.equal(anonFilters.statuses.length, 4);
    assert.equal((await f.app.inject('/api/v1/catalog/works?category=cat-reading')).statusCode, 401);
    assert.equal((await f.app.inject('/api/v1/catalog/works?uncategorized=true')).statusCode, 401);
    assert.equal((await f.app.inject('/api/v1/catalog/filters?category=cat-reading')).statusCode, 401);
    assert.equal((await f.app.inject('/api/v1/catalog/filters?uncategorized=true')).statusCode, 401);

    // Category filtering (canonical ID, alias ID, multi-select OR, uncategorized, and combination + pagination).
    assert.deepEqual(await workNames('category=cat-reading'), ['Alpha']);
    assert.deepEqual(await workNames('category=cat-reading-alias'), ['Alpha']);
    assert.deepEqual(await workNames('category=cat-done'), ['Alpha', 'Beta']);
    assert.deepEqual(await workNames('uncategorized=true'), ['Delta', 'Epsilon', 'Gamma']);
    assert.deepEqual(await workNames('category=cat-reading&uncategorized=true'), ['Alpha', 'Delta', 'Epsilon', 'Gamma']);
    const pagedUncat = (await f.app.inject({ url: '/api/v1/catalog/works?uncategorized=true&offset=1&limit=1', headers: f.headers })).json();
    assert.equal(pagedUncat.total, 3);
    assert.equal(pagedUncat.hasMore, true);
    assert.deepEqual(pagedUncat.items.map((item: { novel: { name: string } }) => item.novel.name), ['Epsilon']);

    // Tag filtering (AND semantics, case-insensitive, leading #, override genres).
    assert.deepEqual(await workNames('tag=%23fantasy'), ['Alpha', 'Beta', 'Delta']);
    assert.deepEqual(await workNames('tag=fantasy&tag=action'), ['Alpha']);
    assert.deepEqual(await workNames('tag=mystery'), ['Delta']);

    // Combined status + category + tag cross-filtered facets.
    const fantasyFilters = (await f.app.inject({ url: '/api/v1/catalog/filters?tag=fantasy&status=Ongoing', headers: f.headers })).json();
    assert.deepEqual(fantasyFilters.sources, [{ id: 'source-a', workCount: 1 }]);
    assert.deepEqual(fantasyFilters.statuses, [
      { status: 'Ongoing', workCount: 1 },
      { status: 'Completed', workCount: 1 },
      { status: 'Cancelled', workCount: 1 },
    ]);
    assert.deepEqual(fantasyFilters.categories, [
      { id: 'cat-reading', name: 'Reading', workCount: 1 },
      { id: 'cat-done', name: 'Done', workCount: 1 },
      { id: 'cat-empty', name: 'Empty', workCount: 0 },
    ]);
    assert.equal(fantasyFilters.uncategorizedCount, 0);
    assert.deepEqual(fantasyFilters.tags, [
      { tag: 'Action', workCount: 1 },
      { tag: 'Fantasy', workCount: 1 },
      { tag: 'Magic', workCount: 1 },
    ]);
  } finally { await f.close(); }
});

test('supports tagMatch=and|or filtering, OR-mode facet counts, validation, and OpenAPI schema', async () => {
  const f = await fixture(true);
  try {
    const mk = (pluginId: string, name: string, status: NovelMetadataV1['novel']['status'], genres: string | null): NovelMetadataV1 => ({
      ...metadata(pluginId, name),
      novel: { ...metadata(pluginId, name).novel, status, genres },
    });
    const alpha = mk('source-a', 'Alpha', 'Ongoing', 'Fantasy, Action, #Magic');
    const beta = mk('source-a', 'Beta', 'Completed', 'Fantasy | Drama');
    const gamma = mk('source-b', 'Gamma', 'On Hiatus', 'Drama, Sci-Fi');
    const delta = mk('source-b', 'Delta', 'Cancelled', null);
    const epsilon = mk('source-b', 'Epsilon', null, 'Action');
    const zeta = mk('source-b', 'Zeta', 'Completed', null);
    for (const work of [alpha, beta, gamma, delta, epsilon, zeta]) await f.putWork(work);

    const deltaId = digest(JSON.stringify([delta.identity.pluginId, delta.identity.novelPath]));
    const overrideRes = await f.app.inject({
      method: 'PUT',
      url: `/api/v1/works/${deltaId}/override`,
      headers: f.headers,
      payload: { schemaVersion: 1, identity: delta.identity, fields: { genres: { value: 'Fantasy, Mystery', updatedAt: 100 } } },
    });
    assert.equal(overrideRes.statusCode, 200, overrideRes.body);

    const workspace = (await f.app.inject({ url: '/api/v1/user-state', headers: f.headers })).json() as { workspaceId: string; epoch: string };
    const merge = async (operations: unknown[]) => {
      const response = await f.app.inject({
        method: 'POST',
        url: '/api/v1/user-state/merge',
        headers: f.headers,
        payload: { workspaceId: workspace.workspaceId, epoch: workspace.epoch, operations },
      });
      assert.equal(response.statusCode, 200, response.body);
      return response.json();
    };
    await merge([
      { operationId: 'cat-reading', entity: { kind: 'category', categoryId: 'cat-reading' }, baseRevision: 0, value: { name: 'Reading', sort: 0, deleted: false } },
      { operationId: 'cat-done', entity: { kind: 'category', categoryId: 'cat-done' }, baseRevision: 0, value: { name: 'Done', sort: 1, deleted: false } },
      { operationId: 'cat-empty', entity: { kind: 'category', categoryId: 'cat-empty' }, baseRevision: 0, value: { name: 'Empty', sort: 2, deleted: false } },
    ]);
    await merge([
      { operationId: 'm-alpha-reading', entity: { kind: 'membership', work: { pluginId: 'source-a', sourceNovelId: 'Alpha', novelPath: '/books/Alpha', name: 'Alpha' }, categoryId: 'cat-reading' }, baseRevision: 0, value: { included: true } },
      { operationId: 'm-alpha-done', entity: { kind: 'membership', work: { pluginId: 'source-a', sourceNovelId: 'Alpha', novelPath: '/books/Alpha', name: 'Alpha' }, categoryId: 'cat-done' }, baseRevision: 0, value: { included: true } },
      { operationId: 'm-beta-done', entity: { kind: 'membership', work: { pluginId: 'source-a', sourceNovelId: 'Beta', novelPath: '/books/Beta', name: 'Beta' }, categoryId: 'cat-done' }, baseRevision: 0, value: { included: true } },
    ]);

    const workNames = async (query: string, auth = true) => {
      const url = query ? `/api/v1/catalog/works?${query}` : '/api/v1/catalog/works';
      const response = await f.app.inject({ url, ...(auth ? { headers: f.headers } : {}) });
      assert.equal(response.statusCode, 200, response.body);
      const page = response.json();
      assert.equal(page.total, page.items.length);
      return page.items.map((item: { novel: { name: string } }) => item.novel.name);
    };
    const getFilters = async (query: string, auth = true) => {
      const url = query ? `/api/v1/catalog/filters?${query}` : '/api/v1/catalog/filters';
      const response = await f.app.inject({ url, ...(auth ? { headers: f.headers } : {}) });
      assert.equal(response.statusCode, 200, response.body);
      return response.json();
    };

    const allWorkNames = ['Alpha', 'Beta', 'Delta', 'Epsilon', 'Gamma', 'Zeta'];
    const allTags = [
      { tag: 'Fantasy', workCount: 3 },
      { tag: 'Action', workCount: 2 },
      { tag: 'Drama', workCount: 2 },
      { tag: 'Magic', workCount: 1 },
      { tag: 'Mystery', workCount: 1 },
      { tag: 'Sci-Fi', workCount: 1 },
    ];

    // Empty tag selection behaves identically across omitted, and, and or (including tagless works).
    assert.deepEqual(await workNames(''), allWorkNames);
    assert.deepEqual(await workNames('tagMatch=and'), allWorkNames);
    assert.deepEqual(await workNames('tagMatch=or'), allWorkNames);
    assert.deepEqual(await workNames('tag=%23&tagMatch=or'), allWorkNames);
    const baselineFilters = await getFilters('');
    assert.deepEqual(await getFilters('tagMatch=and'), baselineFilters);
    assert.deepEqual(await getFilters('tagMatch=or'), baselineFilters);

    // Single tag selection returns identical works for omitted, and, and or, while OR keeps all in-scope tags selectable.
    assert.deepEqual(await workNames('tag=fantasy'), ['Alpha', 'Beta', 'Delta']);
    assert.deepEqual(await workNames('tag=fantasy&tagMatch=and'), ['Alpha', 'Beta', 'Delta']);
    assert.deepEqual(await workNames('tag=fantasy&tagMatch=or'), ['Alpha', 'Beta', 'Delta']);
    assert.deepEqual(await workNames('tag=%23MYSTERY&tagMatch=or'), ['Delta']);

    const singleAndFilters = await getFilters('tag=fantasy&tagMatch=and');
    assert.deepEqual(singleAndFilters, await getFilters('tag=fantasy'));
    assert.deepEqual(singleAndFilters.tags, [
      { tag: 'Fantasy', workCount: 3 },
      { tag: 'Action', workCount: 1 },
      { tag: 'Drama', workCount: 1 },
      { tag: 'Magic', workCount: 1 },
      { tag: 'Mystery', workCount: 1 },
    ]);
    const singleOrFilters = await getFilters('tag=fantasy&tagMatch=or');
    assert.deepEqual(singleOrFilters.sources, singleAndFilters.sources);
    assert.deepEqual(singleOrFilters.statuses, singleAndFilters.statuses);
    assert.deepEqual(singleOrFilters.categories, singleAndFilters.categories);
    assert.equal(singleOrFilters.uncategorizedCount, singleAndFilters.uncategorizedCount);
    assert.deepEqual(singleOrFilters.tags, allTags);

    // Multiple disjoint tags: AND returns empty, OR returns union and preserves all in-scope tags in facets.
    assert.deepEqual(await workNames('tag=magic&tag=sci-fi'), []);
    assert.deepEqual(await workNames('tag=magic&tag=sci-fi&tagMatch=and'), []);
    assert.deepEqual(await workNames('tag=magic&tag=sci-fi&tagMatch=or'), ['Alpha', 'Gamma']);
    assert.deepEqual(await workNames('tag=%23MAGIC&tag=SCI-FI&tagMatch=or'), ['Alpha', 'Gamma']);

    const disjointAndFilters = await getFilters('tag=magic&tag=sci-fi&tagMatch=and');
    assert.deepEqual(disjointAndFilters, await getFilters('tag=magic&tag=sci-fi'));
    assert.deepEqual(disjointAndFilters.sources, []);
    assert.deepEqual(disjointAndFilters.statuses, []);
    assert.deepEqual(disjointAndFilters.categories, [
      { id: 'cat-reading', name: 'Reading', workCount: 0 },
      { id: 'cat-done', name: 'Done', workCount: 0 },
      { id: 'cat-empty', name: 'Empty', workCount: 0 },
    ]);
    assert.equal(disjointAndFilters.uncategorizedCount, 0);
    assert.deepEqual(disjointAndFilters.tags, []);

    const disjointOrFilters = await getFilters('tag=magic&tag=sci-fi&tagMatch=or');
    assert.deepEqual(disjointOrFilters.sources, [
      { id: 'source-a', workCount: 1 },
      { id: 'source-b', workCount: 1 },
    ]);
    assert.deepEqual(disjointOrFilters.statuses, [
      { status: 'Ongoing', workCount: 1 },
      { status: 'On Hiatus', workCount: 1 },
    ]);
    assert.deepEqual(disjointOrFilters.categories, [
      { id: 'cat-reading', name: 'Reading', workCount: 1 },
      { id: 'cat-done', name: 'Done', workCount: 1 },
      { id: 'cat-empty', name: 'Empty', workCount: 0 },
    ]);
    assert.equal(disjointOrFilters.uncategorizedCount, 1);
    assert.deepEqual(disjointOrFilters.tags, allTags);

    // Multiple overlapping tags and pagination in OR mode.
    assert.deepEqual(await workNames('tag=fantasy&tag=action'), ['Alpha']);
    assert.deepEqual(await workNames('tag=fantasy&tag=action&tagMatch=and'), ['Alpha']);
    assert.deepEqual(await workNames('tag=fantasy&tag=action&tagMatch=or'), ['Alpha', 'Beta', 'Delta', 'Epsilon']);
    const pagedOr = (await f.app.inject({
      url: '/api/v1/catalog/works?tag=fantasy&tag=action&tagMatch=or&offset=1&limit=2',
      headers: f.headers,
    })).json();
    assert.equal(pagedOr.total, 4);
    assert.equal(pagedOr.hasMore, true);
    assert.deepEqual(pagedOr.items.map((item: { novel: { name: string } }) => item.novel.name), ['Beta', 'Delta']);

    // OR mode tag facet counts still respect non-tag scope filters (status, source, category, q).
    const statusScopedOr = await getFilters('tag=magic&tag=mystery&tagMatch=or&status=Ongoing');
    assert.deepEqual(statusScopedOr.sources, [{ id: 'source-a', workCount: 1 }]);
    assert.deepEqual(statusScopedOr.statuses, [
      { status: 'Ongoing', workCount: 1 },
      { status: 'Cancelled', workCount: 1 },
    ]);
    assert.deepEqual(statusScopedOr.categories, [
      { id: 'cat-reading', name: 'Reading', workCount: 1 },
      { id: 'cat-done', name: 'Done', workCount: 1 },
      { id: 'cat-empty', name: 'Empty', workCount: 0 },
    ]);
    assert.equal(statusScopedOr.uncategorizedCount, 0);
    assert.deepEqual(statusScopedOr.tags, [
      { tag: 'Action', workCount: 2 },
      { tag: 'Fantasy', workCount: 1 },
      { tag: 'Magic', workCount: 1 },
    ]);

    const sourceScopedOr = await getFilters('tag=fantasy&tag=action&tagMatch=or&source=source-b');
    assert.deepEqual(sourceScopedOr.sources, [
      { id: 'source-a', workCount: 2 },
      { id: 'source-b', workCount: 2 },
    ]);
    assert.deepEqual(sourceScopedOr.statuses, [
      { status: 'Ongoing', workCount: 1 },
      { status: 'Cancelled', workCount: 1 },
    ]);
    assert.equal(sourceScopedOr.uncategorizedCount, 2);
    assert.deepEqual(sourceScopedOr.tags, [
      { tag: 'Action', workCount: 1 },
      { tag: 'Drama', workCount: 1 },
      { tag: 'Fantasy', workCount: 1 },
      { tag: 'Mystery', workCount: 1 },
      { tag: 'Sci-Fi', workCount: 1 },
    ]);

    const categoryScopedOr = await getFilters('tag=magic&tagMatch=or&category=cat-done');
    assert.deepEqual(categoryScopedOr.categories, [
      { id: 'cat-reading', name: 'Reading', workCount: 1 },
      { id: 'cat-done', name: 'Done', workCount: 1 },
      { id: 'cat-empty', name: 'Empty', workCount: 0 },
    ]);
    assert.equal(categoryScopedOr.uncategorizedCount, 0);
    assert.deepEqual(categoryScopedOr.tags, [
      { tag: 'Fantasy', workCount: 2 },
      { tag: 'Action', workCount: 1 },
      { tag: 'Drama', workCount: 1 },
      { tag: 'Magic', workCount: 1 },
    ]);

    const qScopedOr = await getFilters('tag=mystery&tagMatch=or&q=a');
    assert.deepEqual(qScopedOr.tags, [
      { tag: 'Fantasy', workCount: 3 },
      { tag: 'Drama', workCount: 2 },
      { tag: 'Action', workCount: 1 },
      { tag: 'Magic', workCount: 1 },
      { tag: 'Mystery', workCount: 1 },
      { tag: 'Sci-Fi', workCount: 1 },
    ]);

    // Anonymous requests work with tagMatch=or while omitting private categories.
    assert.deepEqual(await workNames('tag=fantasy&tag=sci-fi&tagMatch=or', false), ['Alpha', 'Beta', 'Delta', 'Gamma']);
    const anonOrFilters = await getFilters('tag=fantasy&tag=sci-fi&tagMatch=or', false);
    assert.deepEqual(anonOrFilters.categories, []);
    assert.equal(anonOrFilters.uncategorizedCount, 0);
    assert.deepEqual(anonOrFilters.tags, allTags);

    // Invalid tagMatch values and unknown query keys are rejected cleanly with 400 on both endpoints.
    const invalidQueries = [
      'tagMatch=invalid',
      'tagMatch=OR',
      'tagMatch=AND',
      'tagMatch=',
      'tagMatch=xor',
      'tagMatch=and&tagMatch=or',
      'tagMatch=or&tagMatch=or',
      'tagMode=or',
    ];
    for (const bad of invalidQueries) {
      assert.equal((await f.app.inject({ url: `/api/v1/catalog/works?${bad}`, headers: f.headers })).statusCode, 400, `works?${bad}`);
      assert.equal((await f.app.inject({ url: `/api/v1/catalog/filters?${bad}`, headers: f.headers })).statusCode, 400, `filters?${bad}`);
    }

    // OpenAPI exposes tagMatch with enum and default on both catalog endpoints.
    const openapi = (await f.app.inject('/api/v1/openapi.json')).json();
    for (const path of ['/api/v1/catalog/works', '/api/v1/catalog/filters']) {
      const param = openapi.paths[path].get.parameters.find((entry: { name: string }) => entry.name === 'tagMatch');
      assert.ok(param, `${path} missing tagMatch OpenAPI parameter`);
      assert.deepEqual(param.schema.enum, ['and', 'or']);
      assert.equal(param.schema.default, 'and');
    }
  } finally { await f.close(); }
});
