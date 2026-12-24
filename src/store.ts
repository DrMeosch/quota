import { DatabaseSync } from 'node:sqlite';
import { DAY, iso, isoOrNull } from './time.ts';

const HISTORY = 90 * DAY;
const SCHEMA_VERSION = 1;

/** What one successful poll found. `limit` is null for providers: their budget is in the YAML file. */
export interface Reading {
  fetchedAt: number;
  spend: number;
  limit: number | null;
  /** The budget period that the spend belongs to, null if the source names none. */
  start: number | null;
  end: number | null;
  dataUntil: number | null;
}

/** Keeps every reading for 90 days, and the latest one of each source for good. */
export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    const version = this.db.prepare('PRAGMA user_version').get()?.user_version as number;
    if (version > SCHEMA_VERSION) throw new Error('the database was written by a newer version of this app');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS readings (
        id INTEGER PRIMARY KEY,
        source TEXT NOT NULL,
        question TEXT NOT NULL,
        fetched_at TEXT NOT NULL,
        value TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS readings_by_source ON readings (source, question, id);
      CREATE INDEX IF NOT EXISTS readings_by_time ON readings (fetched_at);
      PRAGMA user_version = ${SCHEMA_VERSION};
    `);
  }

  /** The latest answer to exactly this question, so a changed filter or account never shows an old value. */
  latest(source: string, question: string): Reading | null {
    const row = this.db
      .prepare('SELECT fetched_at, value FROM readings WHERE source = ? AND question = ? ORDER BY id DESC LIMIT 1')
      .get(source, question) as { fetched_at: string; value: string } | undefined;
    if (!row) return null;
    const value = JSON.parse(row.value);
    const time = (text: string | null) => (text === null ? null : Date.parse(text));
    return {
      fetchedAt: Date.parse(row.fetched_at),
      spend: value.spend,
      limit: value.limit,
      start: time(value.start),
      end: time(value.end),
      dataUntil: time(value.data_until),
    };
  }

  save(source: string, question: string, reading: Reading): void {
    const value = {
      spend: reading.spend,
      limit: reading.limit,
      start: isoOrNull(reading.start),
      end: isoOrNull(reading.end),
      data_until: isoOrNull(reading.dataUntil),
    };
    this.db
      .prepare('INSERT INTO readings (source, question, fetched_at, value) VALUES (?, ?, ?, ?)')
      .run(source, question, iso(reading.fetchedAt), JSON.stringify(value));
    this.db
      .prepare(`DELETE FROM readings WHERE fetched_at < ?
        AND id NOT IN (SELECT max(id) FROM readings GROUP BY source, question)`)
      .run(iso(reading.fetchedAt - HISTORY));
  }

  close(): void {
    this.db.close();
  }
}
