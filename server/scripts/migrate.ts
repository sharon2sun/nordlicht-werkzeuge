import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';

const MIGRATIONS_DIR = path.resolve(__dirname, '..', 'migrations');

/**
 * Applies every NNN_name.sql file whose number is above PRAGMA user_version.
 * user_version tracks the schema level, so no extra bookkeeping table is needed
 * (the case study fixes the schema at exactly 7 tables).
 */
export function runMigrations(db: Database.Database): number[] {
  const applied: number[] = [];
  const current = db.pragma('user_version', { simple: true }) as number;
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d+_.+\.sql$/.test(f)).sort();

  for (const file of files) {
    const version = parseInt(file.split('_')[0], 10);
    if (version <= current) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    db.transaction(() => {
      db.exec(sql);
      db.pragma(`user_version = ${version}`);
    })();
    applied.push(version);
  }
  return applied;
}

// `npm run migrate` entry point
if (require.main === module) {
  const { openDb } = require('../db') as typeof import('../db');
  openDb(); // opening applies pending migrations
  console.log('Schema is up to date.');
}