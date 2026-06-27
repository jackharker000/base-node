// SQLite handle setup: WAL mode (so writes never block on the network path), sane
// pragmas, and the shared schema applied.
import Database from 'better-sqlite3';
import type { Database as DB } from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { applySchema } from './schema';

export function openDatabase(dbPath: string, env: NodeJS.ProcessEnv = process.env): DB {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL'); // local DB is authoritative; never block on cloud
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  applySchema(db, env);
  return db;
}

export type { DB };
