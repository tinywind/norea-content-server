import type { DatabaseSync } from 'node:sqlite';
import { problem } from './db.ts';
import type { MigrationInventory, MigrationSnapshot } from './work-migrations.ts';

export interface MigrationChapterDecision {
  discardSourceContent?: true;
  sourceChapterPath: string;
  sourceChapterNumber: string | null;
  targetChapterPath: string | null;
  targetChapterNumber: string | null;
}
export type MigrationLineageChapterDecision = MigrationChapterDecision & {
  sourceMetadataVerified: boolean;
  targetMetadataVerified: boolean;
};
export type MigrationLineageMapping = {
  source: MigrationSnapshot['chapters'][number];
} & ({
  decision: 'copy-source' | 'keep-target';
  target: MigrationSnapshot['chapters'][number];
  targetInventory: MigrationInventory;
} | {
  decision: 'delete-source';
  target: null;
  targetInventory: null;
  discardedSourceInventory?: MigrationInventory;
});
export interface WorkMigrationLineage {
  sequence: number;
  operationId: string;
  /** Exact completed legacy receipt repaired by this new, independently verified operation. */
  legacyOperationId?: string;
  sourceWork: MigrationSnapshot['work'];
  targetWork: MigrationSnapshot['work'];
  deletedSource: { revision: string; sequence: number };
  mappings: MigrationLineageMapping[];
  chapterDecisions: MigrationLineageChapterDecision[];
  fullDecisionCoverage: boolean;
  active: boolean;
}
export type StoredWorkMigrationLineage = Omit<WorkMigrationLineage, 'sequence' | 'active'>;
export interface WorkMigrationPage { items: WorkMigrationLineage[]; cursor: number; hasMore: boolean }
export type WorkMigrationListView = 'full' | 'summary';
export type WorkMigrationDetailView = 'full' | 'summary' | 'replay';

export interface WorkMigrationSummaryWork {
  id: string;
  revision: string;
  identity: MigrationSnapshot['work']['identity'];
}
export interface WorkMigrationSummary {
  sequence: number;
  operationId: string;
  legacyOperationId?: string;
  sourceWork: WorkMigrationSummaryWork;
  targetWork: WorkMigrationSummaryWork;
  deletedSource: { revision: string; sequence: number };
  fullDecisionCoverage: boolean;
  active: boolean;
}
type StoredWorkMigrationSummary = Omit<WorkMigrationSummary, 'sequence' | 'active'>;
export interface WorkMigrationSummaryPage { items: WorkMigrationSummary[]; cursor: number; hasMore: boolean }

export type MigrationReplayMapping = {
  source: MigrationSnapshot['chapters'][number];
} & ({
  decision: 'copy-source' | 'keep-target';
  target: MigrationSnapshot['chapters'][number];
} | {
  decision: 'delete-source';
  target: null;
});
export interface WorkMigrationReplayLineage {
  sequence: number;
  operationId: string;
  legacyOperationId?: string;
  sourceWork: MigrationSnapshot['work'];
  targetWork: MigrationSnapshot['work'];
  deletedSource: { revision: string; sequence: number };
  mappings: MigrationReplayMapping[];
  chapterDecisions: MigrationLineageChapterDecision[];
  fullDecisionCoverage: boolean;
  active: boolean;
}

const summaryCacheByDb = new WeakMap<DatabaseSync, Map<string, StoredWorkMigrationSummary>>();

function summaryCacheFor(db: DatabaseSync): Map<string, StoredWorkMigrationSummary> {
  let cache = summaryCacheByDb.get(db);
  if (!cache) {
    cache = new Map();
    summaryCacheByDb.set(db, cache);
  }
  return cache;
}

function toStoredSummary(entry: StoredWorkMigrationLineage): StoredWorkMigrationSummary {
  return {
    operationId: entry.operationId,
    ...(entry.legacyOperationId === undefined ? {} : { legacyOperationId: entry.legacyOperationId }),
    sourceWork: {
      id: entry.sourceWork.id,
      revision: entry.sourceWork.revision,
      identity: entry.sourceWork.identity,
    },
    targetWork: {
      id: entry.targetWork.id,
      revision: entry.targetWork.revision,
      identity: entry.targetWork.identity,
    },
    deletedSource: entry.deletedSource,
    fullDecisionCoverage: entry.fullDecisionCoverage,
  };
}

function stripChapterComposition(work: MigrationSnapshot['work']): MigrationSnapshot['work'] {
  if (!work.metadata || !Object.hasOwn(work.metadata, 'chapterComposition')) return work;
  const { chapterComposition: _chapterComposition, ...metadata } = work.metadata;
  return { ...work, metadata };
}

function toReplayMapping(mapping: MigrationLineageMapping): MigrationReplayMapping {
  if (mapping.decision === 'delete-source') {
    return { source: mapping.source, decision: 'delete-source', target: null };
  }
  return { source: mapping.source, decision: mapping.decision, target: mapping.target };
}

function toReplayLineage(entry: WorkMigrationLineage): WorkMigrationReplayLineage {
  return {
    sequence: entry.sequence,
    operationId: entry.operationId,
    ...(entry.legacyOperationId === undefined ? {} : { legacyOperationId: entry.legacyOperationId }),
    sourceWork: stripChapterComposition(entry.sourceWork),
    targetWork: stripChapterComposition(entry.targetWork),
    deletedSource: entry.deletedSource,
    mappings: entry.mappings.map(toReplayMapping),
    chapterDecisions: entry.chapterDecisions,
    fullDecisionCoverage: entry.fullDecisionCoverage,
    active: entry.active,
  };
}

function loadStoredSummary(db: DatabaseSync, operationId: string): StoredWorkMigrationSummary | undefined {
  const cache = summaryCacheFor(db);
  const cached = cache.get(operationId);
  if (cached) return cached;
  const row = db.prepare('SELECT entry FROM work_migration_lineage WHERE operation_id=?')
    .get(operationId) as { entry: string } | undefined;
  if (!row) return undefined;
  const summary = toStoredSummary(JSON.parse(row.entry) as StoredWorkMigrationLineage);
  if (!db.isTransaction) cache.set(operationId, summary);
  return summary;
}

/** Called inside the same transaction as source retirement and its receipt. */
export function recordWorkMigrationLineage(db: DatabaseSync, entry: StoredWorkMigrationLineage, now = Date.now()): void {
  if (!db.isTransaction) throw new Error('Migration lineage must commit with source retirement');
  db.prepare('INSERT INTO work_migration_lineage(operation_id,source_work_id,target_work_id,entry) VALUES(?,?,?,?)')
    .run(entry.operationId, entry.sourceWork.id, entry.targetWork.id, JSON.stringify(entry));
  db.prepare('INSERT INTO work_migration_events(operation_id,active,retired_at) VALUES(?,1,?)').run(entry.operationId, now);
}

/** Explicit restoration revokes migration exclusions without reversing migrated user data. */
export function deactivateWorkMigrationsForSource(db: DatabaseSync, sourceId: string, confirmedOperationId?: string): void {
  if (!db.isTransaction) throw new Error('Migration revocation must commit with source restoration');
  const rows = db.prepare('SELECT l.operation_id FROM work_migration_lineage l JOIN work_migration_events e ON e.operation_id=l.operation_id WHERE l.source_work_id=? AND e.active=1 AND e.sequence=(SELECT max(sequence) FROM work_migration_events WHERE operation_id=l.operation_id)')
    .all(sourceId) as { operation_id: string }[];
  for (const row of rows) db.prepare('INSERT INTO work_migration_events(operation_id,active) VALUES(?,0)').run(row.operation_id);
  if (confirmedOperationId) {
    const record = db.prepare('INSERT OR IGNORE INTO work_migration_restorations(operation_id,source_work_id) VALUES(?,?)');
    record.run(confirmedOperationId, sourceId);
    const lineage = db.prepare('SELECT entry FROM work_migration_lineage WHERE operation_id=? AND source_work_id=?')
      .get(confirmedOperationId, sourceId) as { entry: string } | undefined;
    const legacyId = lineage ? (JSON.parse(lineage.entry) as StoredWorkMigrationLineage).legacyOperationId : undefined;
    if (legacyId) record.run(legacyId, sourceId);
  }
}

/** A metadata upload cannot implicitly undo an already verified source retirement. */
export function assertExplicitMigrationRestore(db: DatabaseSync, sourceId: string, supplied?: string): void {
  const active = db.prepare('SELECT l.operation_id FROM work_migration_lineage l JOIN work_migration_events e ON e.operation_id=l.operation_id WHERE l.source_work_id=? AND e.active=1 AND e.sequence=(SELECT max(sequence) FROM work_migration_events WHERE operation_id=l.operation_id) ORDER BY e.sequence DESC LIMIT 1')
    .get(sourceId) as { operation_id: string } | undefined;
  // Older servers saved the exact retirement receipt but had no lineage table.
  const legacy = db.prepare("SELECT m.operation_id FROM work_migrations m JOIN work_tombstones t ON t.work_id=m.source_work_id WHERE m.source_work_id=? AND t.deleted=1 AND json_extract(m.result,'$.deletedWork.sequence')=t.sequence AND json_extract(m.result,'$.deletedWork.deleted')=1 LIMIT 1")
    .get(sourceId) as { operation_id: string } | undefined;
  const expected = active?.operation_id ?? legacy?.operation_id;
  if (expected && supplied !== expected) throw problem(409, 'Migrated source restoration requires its exact restoreMigrationOperationId and an explicit user restore action');
  if (supplied && !expected) throw problem(409, 'Migration restoration confirmation is stale or does not name the current retired source');
}

export function assertMigrationNotRevoked(db: DatabaseSync, sourceId: string, legacyOperationId: string): void {
  if (db.prepare('SELECT 1 FROM work_migration_restorations WHERE operation_id=? AND source_work_id=?').get(legacyOperationId, sourceId)
    || db.prepare("SELECT 1 FROM work_migration_lineage l JOIN work_migration_events e ON e.operation_id=l.operation_id WHERE l.source_work_id=? AND (l.operation_id=? OR json_extract(l.entry,'$.legacyOperationId')=?) AND e.active=0 LIMIT 1")
      .get(sourceId, legacyOperationId, legacyOperationId)) {
    throw problem(409, 'This migration was explicitly restored; automatic reconciliation is revoked');
  }
}

/**
 * Coalesce superseded events before pagination: a new device must never replay
 * an earlier active event for an operation that has already been revoked.
 * The immutable lineage and append-only events remain available after source
 * deletion, target migration, database reopen, and ordinary metadata uploads.
 */
export function readWorkMigrations(db: DatabaseSync, after: number, limit: number, workId?: string): WorkMigrationPage {
  const head = (db.prepare('SELECT coalesce(max(sequence),0) AS n FROM work_migration_events').get() as { n: number }).n;
  if (after > head) throw problem(409, 'Migration cursor is ahead of the server');
  const related = workId ? 'WITH RECURSIVE related(work_id) AS (SELECT ? UNION SELECT CASE WHEN l.source_work_id=r.work_id THEN l.target_work_id ELSE l.source_work_id END FROM work_migration_lineage l JOIN related r ON l.source_work_id=r.work_id OR l.target_work_id=r.work_id) ' : '';
  const filter = workId ? ' AND (l.source_work_id IN (SELECT work_id FROM related) OR l.target_work_id IN (SELECT work_id FROM related))' : '';
  const rows = db.prepare(related + 'SELECT l.entry,e.sequence,e.active FROM work_migration_events e JOIN work_migration_lineage l ON l.operation_id=e.operation_id WHERE e.sequence>? AND e.sequence=(SELECT max(sequence) FROM work_migration_events WHERE operation_id=e.operation_id)' + filter + ' ORDER BY e.sequence LIMIT ?')
    .all(...(workId ? [workId] : []), after, limit + 1) as { entry: string; sequence: number; active: number }[];
  const items = rows.slice(0, limit).map(row => ({ ...JSON.parse(row.entry) as StoredWorkMigrationLineage, sequence: row.sequence, active: Boolean(row.active) }));
  return { items, cursor: items.at(-1)?.sequence ?? after, hasMore: rows.length > limit };
}

/** Lightweight feed for source holds, target redirects, and deciding whether local replay is needed. */
export function readWorkMigrationSummaries(db: DatabaseSync, after: number, limit: number, workId?: string): WorkMigrationSummaryPage {
  const head = (db.prepare('SELECT coalesce(max(sequence),0) AS n FROM work_migration_events').get() as { n: number }).n;
  if (after > head) throw problem(409, 'Migration cursor is ahead of the server');
  const related = workId ? 'WITH RECURSIVE related(work_id) AS (SELECT ? UNION SELECT CASE WHEN l.source_work_id=r.work_id THEN l.target_work_id ELSE l.source_work_id END FROM work_migration_lineage l JOIN related r ON l.source_work_id=r.work_id OR l.target_work_id=r.work_id) ' : '';
  const filter = workId ? ' AND (l.source_work_id IN (SELECT work_id FROM related) OR l.target_work_id IN (SELECT work_id FROM related))' : '';
  const join = workId ? ' JOIN work_migration_lineage l ON l.operation_id=e.operation_id' : '';
  const rows = db.prepare(related + 'SELECT e.operation_id,e.sequence,e.active FROM work_migration_events e' + join + ' WHERE e.sequence>? AND e.sequence=(SELECT max(sequence) FROM work_migration_events WHERE operation_id=e.operation_id)' + filter + ' ORDER BY e.sequence LIMIT ?')
    .all(...(workId ? [workId] : []), after, limit + 1) as { operation_id: string; sequence: number; active: number }[];
  const items = rows.slice(0, limit).map(row => {
    const stored = loadStoredSummary(db, row.operation_id);
    if (!stored) throw problem(404, 'Work migration not found');
    return { ...stored, sequence: row.sequence, active: Boolean(row.active) };
  });
  return { items, cursor: items.at(-1)?.sequence ?? after, hasMore: rows.length > limit };
}

/** Current state for resumable clients to recheck immediately before applying. */
export function readWorkMigration(db: DatabaseSync, operationId: string): WorkMigrationLineage {
  const row = db.prepare('SELECT l.entry,e.sequence,e.active FROM work_migration_lineage l JOIN work_migration_events e ON e.operation_id=l.operation_id WHERE l.operation_id=? ORDER BY e.sequence DESC LIMIT 1')
    .get(operationId) as { entry: string; sequence: number; active: number } | undefined;
  if (!row) throw problem(404, 'Work migration not found');
  return { ...JSON.parse(row.entry) as StoredWorkMigrationLineage, sequence: row.sequence, active: Boolean(row.active) };
}

export function readWorkMigrationSummary(db: DatabaseSync, operationId: string): WorkMigrationSummary {
  const row = db.prepare('SELECT sequence,active FROM work_migration_events WHERE operation_id=? ORDER BY sequence DESC LIMIT 1')
    .get(operationId) as { sequence: number; active: number } | undefined;
  if (!row) throw problem(404, 'Work migration not found');
  const stored = loadStoredSummary(db, operationId);
  if (!stored) throw problem(404, 'Work migration not found');
  return { ...stored, sequence: row.sequence, active: Boolean(row.active) };
}

export function readWorkMigrationReplay(db: DatabaseSync, operationId: string): WorkMigrationReplayLineage {
  return toReplayLineage(readWorkMigration(db, operationId));
}
