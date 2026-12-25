import React, { useCallback, useEffect, useRef, useState } from 'react';

const API_BASE_URL = (process.env.REACT_APP_API_URL || '').replace(/\/$/, '');
const INITIAL_DELAY_MS = 1_500;
const MAX_DELAY_MS = 8_000;

async function checkHealth(signal) {
  const response = await fetch(`${API_BASE_URL}/health`, {
    method: 'GET',
    cache: 'no-store',
    signal,
  });
  if (!response.ok) throw new Error(`Health check returned ${response.status}.`);
}

/**
 * Holds the app at a friendly startup screen while a free-tier backend wakes.
 * No authenticated request is issued until the backend has returned HTTP 200.
 */
export function BackendWarmupGate({ children }) {
  const [state, setState] = useState('checking');
  const [attempt, setAttempt] = useState(0);
  const timerRef = useRef(null);
  const controllerRef = useRef(null);

  const cancelPending = useCallback(() => {
    if (timerRef.current) window.clearTimeout(timerRef.current);
    controllerRef.current?.abort();
  }, []);

  const probe = useCallback(async (nextAttempt = 0) => {
    cancelPending();
    setState(nextAttempt >= 2 ? 'waking' : 'checking');
    setAttempt(nextAttempt);
    const controller = new AbortController();
    controllerRef.current = controller;

    try {
      await checkHealth(controller.signal);
      setState('ready');
    } catch (_) {
      setState(nextAttempt >= 7 ? 'unavailable' : 'waking');
      const delay = Math.min(INITIAL_DELAY_MS * (2 ** Math.min(nextAttempt, 3)), MAX_DELAY_MS);
      timerRef.current = window.setTimeout(() => probe(nextAttempt + 1), delay);
    }
  }, [cancelPending]);

  useEffect(() => {
    probe();
    return cancelPending;
  }, [probe, cancelPending]);

  if (state === 'ready') return children;

  const isUnavailable = state === 'unavailable';
  return (
    <main className="backend-warmup" aria-live="polite">
      <section className="backend-warmup-card">
        <div className="backend-warmup-logo" aria-hidden="true">Lipi<span>AI</span></div>
        <div className="backend-warmup-spinner" aria-hidden="true" />
        <h1>{isUnavailable ? 'The server is taking longer than usual' : 'Starting Lipi AI'}</h1>
        <p>
          {isUnavailable
            ? 'Your free-tier workspace may be waking up. Check your connection, then try again.'
            : 'Connecting to your secure document workspace. This can take a moment after inactivity.'}
        </p>
        <p className="backend-warmup-status">{attempt ? `Connection attempt ${attempt + 1}` : 'Checking server status'}</p>
        {isUnavailable && (
          <button type="button" className="backend-warmup-retry" onClick={() => probe()}>
            Retry connection
          </button>
        )}
      </section>
    </main>
  );
}
