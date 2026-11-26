export const isJsonRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Finds a top-level record array or one wrapped by an object. */
export function findJsonRecords(data: unknown): unknown[] | null {
  if (Array.isArray(data)) return data;
  if (!isJsonRecord(data)) return null;
  for (const value of Object.values(data)) {
    if (Array.isArray(value) && value.some(isJsonRecord)) return value;
  }
  return null;
}
