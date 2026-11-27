import { useState } from 'react';
import Import from './pages/Import';
import Reconcile from './pages/Reconcile';
import DataBrowser from './pages/DataBrowser';

const TABS = [
  { id: 'import', label: 'Import' },
  { id: 'reconcile', label: 'Reconciliation' },
  { id: 'data', label: 'Data' },
] as const;
type TabId = (typeof TABS)[number]['id'];

export default function App() {
  const [tab, setTab] = useState<TabId>('import');
  return (
    <div className="min-h-screen">
      <header className="border-b border-line bg-white">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-6">
          <div className="py-4 text-sm font-semibold">Nordlicht Werkzeuge · Data migration</div>
          <nav className="flex gap-1" aria-label="Pages">
            {TABS.map((t) => (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                aria-current={tab === t.id ? 'page' : undefined}
                className={`border-b-2 px-4 py-4 text-sm ${
                  tab === t.id ? 'border-aurora font-medium text-ink' : 'border-transparent text-muted hover:text-ink'
                }`}
              >
                {t.label}
              </button>
            ))}
          </nav>
        </div>
      </header>
      <main className="mx-auto max-w-7xl px-6 py-8">
        {tab === 'import' && <Import />}
        {tab === 'reconcile' && <Reconcile />}
        {tab === 'data' && <DataBrowser />}
      </main>
    </div>
  );
}