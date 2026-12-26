import { z } from 'zod';

import { progressTransaction, progressSchemaMigration } from './history.js';
import { journalText, type JournalSql } from './postgresJournalSql.js';

type Rewrite = (sql: string) => string;
/** Explicit operator action. Scheduled scans never acquire DDL locks. */
export async function initializeHistory(execute: JournalSql, rewrite: Rewrite = (sql) => sql) {
  await execute(
    rewrite(`BEGIN;
create table if not exists metric_progress_samples (
       id bigserial primary key,
       profile_id text not null,
       profile_label text not null,
       observed_at timestamptz not null,
       value_a integer,
       value_b integer,
       source_status text not null,
       recorded_at timestamptz not null default now(),
       unique (profile_id, observed_at)
     );
     create index if not exists metric_progress_samples_profile_time_idx
       on metric_progress_samples (profile_id, observed_at);
     create table if not exists metric_progress_events (
       id bigserial primary key,
       profile_id text not null,
       observed_at timestamptz not null,
       event_type text not null check (event_type in ('value_a_increased', 'value_b_increased', 'activated')),
       previous_value_a integer,
       value_a integer,
       previous_value_b integer,
       value_b integer,
       recorded_at timestamptz not null default now(),
       unique (profile_id, observed_at, event_type)
     );
     create index if not exists metric_progress_events_profile_time_idx
       on metric_progress_events (profile_id, observed_at);
    ${progressSchemaMigration}
    COMMIT;`)
  );
}

/** Re-read persisted events even on a duplicate sample: the previous process
 * may have committed the sample but stopped before acknowledging the spool. */
export async function storeProgress(
  execute: JournalSql,
  sample: Parameters<typeof progressTransaction>[0],
  rewrite: Rewrite = (sql) => sql
) {
  await execute(rewrite(progressTransaction(sample)));
  const saved = await execute(
    rewrite(`SELECT coalesce(json_agg(event_type),'[]'::json) FROM metric_progress_events
    WHERE profile_id=${journalText(sample.profile)} AND observed_at=${journalText(sample.observedAt)}::timestamptz;`)
  );
  return z.array(z.string()).parse(JSON.parse(saved.trim()));
}
