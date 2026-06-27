// Locate and apply the SHARED schema (contracts/schema.sql) — the Pi consumes the same
// DDL the cloud does, rather than re-declaring tables here.
import { readFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Database } from 'better-sqlite3';

/** Resolve contracts/schema.sql: env override, then walk up from cwd. */
export function resolveSchemaPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.SRT_SCHEMA_PATH && existsSync(env.SRT_SCHEMA_PATH)) return env.SRT_SCHEMA_PATH;
  const candidates = [
    join(process.cwd(), 'contracts/schema.sql'),
    join(process.cwd(), '../contracts/schema.sql'),
    join(process.cwd(), '../../contracts/schema.sql'),
  ];
  for (const c of candidates) if (existsSync(c)) return resolve(c);
  throw new Error(
    'contracts/schema.sql not found. Set SRT_SCHEMA_PATH or run from the repo / gateway directory.',
  );
}

export function readSchemaSql(env: NodeJS.ProcessEnv = process.env): string {
  return readFileSync(resolveSchemaPath(env), 'utf8');
}

/** Apply the shared schema (idempotent: all CREATE TABLE IF NOT EXISTS / ON CONFLICT). */
export function applySchema(db: Database, env: NodeJS.ProcessEnv = process.env): void {
  db.exec(readSchemaSql(env));
}
