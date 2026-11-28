import fs from 'node:fs';
import path from 'node:path';
import sqlite3 from 'sqlite3';
import { open } from 'sqlite';
import type { DbClient } from './database';
import { runMigrations } from './scripts/migrate';

export const DB_PATH = process.env.AGENTF_DB ?? path.resolve(process.cwd(), 'data', 'agentf.db');

export interface AppDatabase extends DbClient {
  close(): Promise<void>;
}

/** Opens the local SQLite file and applies pending migrations. */
export async function openDb(dbPath: string = DB_PATH): Promise<AppDatabase> {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const connection = await open({ filename: dbPath, driver: sqlite3.Database });
  connection.configure('busyTimeout', 5000);
  const bindParams = (params: unknown[]) => params.map((param) => {
    if (param === null || typeof param !== 'object' || Array.isArray(param)) return param;
    const prototype = Object.getPrototypeOf(param);
    if (prototype !== Object.prototype && prototype !== null) return param;
    return Object.fromEntries(
      Object.entries(param).map(([name, value]) => [name.startsWith('$') || name.startsWith(':') || name.startsWith('@') ? name : `@${name}`, value]),
    );
  });
  const db: AppDatabase = {
    get: (sql, ...params) => connection.get(sql, ...bindParams(params)),
    all: (sql, ...params) => connection.all(sql, ...bindParams(params)),
    run: (sql, ...params) => connection.run(sql, ...bindParams(params)),
    exec: (sql) => connection.exec(sql),
    close: () => connection.close(),
  };
  await db.exec('PRAGMA journal_mode = DELETE');
  await db.exec('PRAGMA foreign_keys = ON');
  try {
    await runMigrations(db);
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}
