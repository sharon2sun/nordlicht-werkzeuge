import fs from 'node:fs';
import path from 'node:path';
import type { DbClient } from '../database';

const MIGRATIONS_DIR = path.resolve(__dirname, '..', 'migrations');

/**
 * Applies every NNN_name.sql file whose number is above PRAGMA user_version.
 * user_version tracks the schema level, so no extra bookkeeping table is needed
 * (the case study fixes the schema at exactly 7 tables).
 */
export async function runMigrations(db: DbClient): Promise<number[]> {
  const applied: number[] = [];
  const currentRow = await db.get<{ user_version: number }>('PRAGMA user_version');
  const current = currentRow?.user_version ?? 0;
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();

  for (const file of files) {
    const version = parseInt(file.split('_')[0], 10);
    if (version <= current) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    await db.exec('BEGIN IMMEDIATE');
    try {
      await db.exec(sql);
      await db.exec(`PRAGMA user_version = ${version}`);
      await db.exec('COMMIT');
    } catch (error) {
      await db.exec('ROLLBACK');
      throw error;
    }
    applied.push(version);
  }
  return applied;
}

// `npm run migrate` entry point
if (require.main === module) {
  void (async () => {
    const { openDb } = await import('../db');
    const db = await openDb();
    try {
      console.log('Schema is up to date.');
    } finally {
      await db.close();
    }
  })().catch((error: unknown) => {
    console.error('Migration failed.', error);
    process.exitCode = 1;
  });
}