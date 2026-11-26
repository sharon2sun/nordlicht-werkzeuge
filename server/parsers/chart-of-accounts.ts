export interface AccountRecord {
  accountNo: string;
  name: string;
  accountType: string | null;
}

export interface AccountRowResult {
  record: AccountRecord | null;
  rejects: { field: string; message: string; rawValue: string | null }[];
}

export function parseAccountRow(cells: Record<string, string>): AccountRowResult {
  const get = (key: string) => (cells[key] ?? '').normalize('NFC').trim();
  const accountNo = get('account');
  const name = get('name');
  const rejects: AccountRowResult['rejects'] = [];

  if (accountNo === '') {
    rejects.push({ field: 'account', message: 'Account number is empty.', rawValue: null });
  }
  if (name === '') {
    rejects.push({ field: 'name', message: 'Account name is empty.', rawValue: null });
  }
  if (rejects.length > 0) return { record: null, rejects };

  return {
    record: { accountNo, name, accountType: get('type') || null },
    rejects,
  };
}
