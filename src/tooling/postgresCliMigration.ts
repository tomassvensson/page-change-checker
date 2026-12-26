import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import Database from 'better-sqlite3';

import { parseConfig } from '../cli/config.js';
import { acquireFileLock } from '../core/fileLock.js';
import { monitorSettingsSchema } from '../monitor/config.js';
import { atomicWrite } from '../monitor/journal.js';
import { postgresJournalClient } from '../monitor/postgresJournalClient.js';
import type { JournalSql } from '../monitor/postgresJournalSql.js';
import { journalText as text } from '../monitor/postgresJournalSql.js';
import { cliStorageLockPath } from '../storage/cliStorage.js';
import { resolveUrls } from '../storage/db.js';
import { cliNamespace, setupPostgresCliSchema } from '../storage/postgresCliSchema.js';
import { resolvePostgresUrls } from '../storage/postgresConfiguredUrls.js';

const tables = {
  urls: ['id', 'url', 'enabled', 'last_http_status', 'last_checked_at', 'tags'],
  watch_targets: [
    'id',
    'url_id',
    'name',
    'css_path',
    'element_index',
    'compare_mode',
    'last_content',
    'enabled'
  ],
  login_checks: [
    'id',
    'url_id',
    'css_path',
    'element_index',
    'compare_mode',
    'expected_content',
    'description',
    'last_seen_content',
    'last_matched'
  ]
} as const;

const emptyOnly = new Set([
  'monitor_outbox',
  'monitor_delivery',
  'monitor_routes',
  'monitor_events',
  'monitor_spool',
  'monitor_baselines',
  'monitor_storage',
  'monitor_targets'
]);

function importTables(db: Database.Database, includeChecks: boolean) {
  const ledger = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'monitor_*'")
    .pluck()
    .all() as string[];
  if (!ledger.length) return tables;
  if (!includeChecks || !ledger.includes('monitor_checks'))
    throw new Error('Legacy CLI import cannot migrate a notification ledger');
  for (const table of ledger) {
    if (table === 'monitor_checks') continue;
    if (!emptyOnly.has(table) || db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())
      throw new Error('Unsupported or nonempty notification ledger; settings unchanged');
  }
  return {
    ...tables,
    monitor_checks: ['id', 'target', 'started', 'ended', 'validated', 'http_status', 'record']
  };
}

/** Original row IDs are receipt keys. Verify them and the byte-exact history
 * inside the same transaction, before the destination can become visible. */
function verifyChecks(qualified: string, rows: Record<string, unknown>[]) {
  const hash = createHash('sha256');
  for (const row of rows) {
    if (typeof row.record !== 'string' || typeof row.id !== 'bigint')
      throw new Error('Invalid check record');
    hash.update(
      row.id.toString() + ':' + createHash('sha256').update(row.record).digest('hex') + ';'
    );
  }
  return `DO $$ BEGIN IF (SELECT encode(sha256(convert_to(coalesce(string_agg(
    id::text || ':' || encode(sha256(convert_to(record,'UTF8')),'hex') || ';','' ORDER BY id),''),'UTF8')),'hex')
    FROM ${qualified}) <> '${hash.digest('hex')}' THEN RAISE EXCEPTION 'Imported check history differs'; END IF; END; $$;`;
}

/** Import into a fresh namespace; never silently drop outstanding deliveries. */
export async function importLegacyCli(
  db: Database.Database,
  schema: string,
  execute: JournalSql,
  includeChecks = false
): Promise<Record<string, number>> {
  const ns = cliNamespace(schema);
  let setup = '';
  await setupPostgresCliSchema(schema, (statement) => {
    const prefix = 'BEGIN;\n',
      suffix = 'COMMIT;';
    setup =
      statement.startsWith(prefix) && statement.endsWith(suffix)
        ? statement.slice(prefix.length, -suffix.length).trimEnd()
        : '';
    if (!setup) throw new Error('Expected transactional CLI schema setup');
    return Promise.resolve('');
  });
  const counts: Record<string, number> = {};
  const imports = [
    `BEGIN;
      SELECT pg_advisory_xact_lock(hashtext(${text(ns)}), 77132);
      DO $$ BEGIN IF to_regnamespace(${text(schema)}) IS NOT NULL
      THEN RAISE EXCEPTION 'CLI destination already exists'; END IF; END; $$;`,
    setup
  ];
  const statements = db.transaction(() => {
    for (const [table, fields] of Object.entries(importTables(db, includeChecks))) {
      const actual = db.pragma(`table_info(${table})`) as { name: string }[];
      if (
        actual.length !== fields.length ||
        fields.some((field) => !actual.some((col) => col.name === field))
      )
        throw new Error('Unexpected legacy CLI table structure');
      const rows = db
        .prepare(`SELECT ${fields.join(',')} FROM ${table} ORDER BY id`)
        .safeIntegers()
        .all() as Record<string, unknown>[];
      counts[table] = rows.length;
      const qualified = `${ns}.${table}`;
      for (const row of rows)
        imports.push(`INSERT INTO ${qualified}(${fields.join(',')}) VALUES
          (${fields.map((field) => legacyValue(row[field])).join(',')});`);
      if (table === 'monitor_checks') imports.push(verifyChecks(qualified, rows));
      imports.push(`DO $$ BEGIN IF (SELECT count(*) FROM ${qualified}) <> ${rows.length}
        THEN RAISE EXCEPTION 'CLI table count does not match'; END IF; END; $$;
        SELECT setval(pg_get_serial_sequence('${qualified}','id'),GREATEST(COALESCE(max(id),0),1),
          COALESCE(max(id)>=1,false)) FROM ${qualified};`);
    }
    return imports.join('\n') + '\nCOMMIT;';
  })();
  await execute(statements);
  return counts;
}

function legacyValue(value: unknown): string {
  if (value === null) return 'NULL';
  if (typeof value === 'string') return text(value);
  if (typeof value === 'bigint') return value.toString();
  throw new Error('Unexpected legacy CLI column value');
}

async function switchCli(
  configFile: string,
  monitorSettingsFile: string,
  schema: string,
  disableInteractive: boolean,
  includeChecks: boolean
) {
  cliNamespace(schema);
  const original = readFileSync(configFile, 'utf8');
  const raw = JSON.parse(original) as { login?: { interactive?: boolean } };
  const input = disableInteractive ? { ...raw, login: { ...raw.login, interactive: false } } : raw;
  const config = parseConfig(input);
  if (config.databaseBackend?.type === 'postgres') throw new Error('CLI already uses PostgreSQL');
  const monitor = monitorSettingsSchema.parse(
    JSON.parse(readFileSync(monitorSettingsFile, 'utf8').replace(/^\uFEFF/u, ''))
  );
  if (monitor.journal?.backend !== 'postgres')
    throw new Error('Native monitor connection is unavailable');
  const { host, port, database, username, psqlPath, connectTimeoutSeconds } = monitor.journal;
  const connection = { host, port, database, username, psqlPath, connectTimeoutSeconds };
  const next = {
    ...input,
    databaseBackend: { ...connection, type: 'postgres', schema }
  };
  const selected = parseConfig({ ...config, databaseBackend: next.databaseBackend });
  const pgConnection = { host, port, database, user: username, psqlPath, connectTimeoutSeconds };
  const sqliteLock = acquireFileLock(cliStorageLockPath(config));
  try {
    const postgresLock = acquireFileLock(cliStorageLockPath(selected));
    try {
      const backupDir = join(dirname(configFile), 'data', 'cli-migration-backups');
      mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      const backup = join(backupDir, `settings-before-postgres-${Date.now().toString(36)}.json`);
      if (existsSync(backup)) throw new Error('CLI settings backup already exists');
      const db = new Database(config.databasePath, { readonly: true, fileMustExist: true });
      try {
        const source = resolveUrls(db, config, { includeUnseeded: true });
        const execute = postgresJournalClient(pgConnection);
        const counts = await importLegacyCli(db, schema, execute, includeChecks);
        const destination = await resolvePostgresUrls(
          schema,
          postgresJournalClient(pgConnection, true),
          selected,
          { includeUnseeded: true }
        );
        if (!isDeepStrictEqual(source, destination))
          throw new Error('Imported CLI baselines did not match; settings unchanged');
        if (readFileSync(configFile, 'utf8') !== original)
          throw new Error('CLI configuration changed during migration; settings unchanged');
        atomicWrite(backup, original);
        atomicWrite(configFile, JSON.stringify(next, null, 2) + '\n');
        console.log(JSON.stringify({ result: 'CLI switched to PostgreSQL', counts }));
      } finally {
        db.close();
      }
    } finally {
      postgresLock.release();
    }
  } finally {
    sqliteLock.release();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const [config, monitor, schema, option, ...extra] = process.argv.slice(2);
  if (
    !config ||
    !monitor ||
    !schema ||
    extra.length ||
    (option && !['--disable-interactive-login', '--include-check-history'].includes(option))
  )
    throw new Error(
      'Usage: postgresCliMigration <local cli config> <local monitor settings> <new CLI schema> [--disable-interactive-login|--include-check-history]'
    );
  await switchCli(
    resolve(config),
    resolve(monitor),
    schema,
    option === '--disable-interactive-login',
    option === '--include-check-history'
  );
}
