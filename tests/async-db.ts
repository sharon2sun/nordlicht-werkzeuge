import { openDb, type AppDatabase } from '../server/db';

export type TestDatabase = AppDatabase;

export async function openTestDb(): Promise<TestDatabase> {
  return openDb(':memory:');
}
