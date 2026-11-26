import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { runMigrations } from './scripts/migrate';

export const DB_PATH = process.env.AGENTF_DB ?? path.resolve(process.cwd(), 'data', 'agentf.db');

/** Opens (creating if missing) the local SQLite file and applies pending migrations. */
export function openDb(dbPath: string = DB_PATH): Database.Database {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = DELETE'); // single-file database: no -wal / -shm side files
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}