import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './index.css';

/** Keeps a render crash readable instead of leaving a blank page. */
class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div role="alert" className="mx-auto mt-16 max-w-xl rounded border border-line bg-white p-6">
        <h1 className="text-lg font-semibold">The page crashed</h1>
        <p className="mt-2 text-sm text-muted">{this.state.error.message}</p>
        <button
          onClick={() => window.location.reload()}
          className="mt-4 rounded bg-aurora px-4 py-2 text-sm font-medium text-white hover:bg-aurora-dark"
        >
          Reload
        </button>
      </div>
    );
  }
}

const container = document.getElementById('root');
if (!container) throw new Error('Missing #root element in index.html');

ReactDOM.createRoot(container).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);