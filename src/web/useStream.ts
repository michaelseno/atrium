import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "./api";

export interface StreamEvent { id: number; taskId: string | null; type: string; payload?: unknown; createdAt?: string }

interface Listener { onEvent(e: StreamEvent): void; onReconnect(): void }

// One EventSource for the whole app, shared by every subscriber and closed when the last one leaves.
// The server does not replay missed events, so after a drop + reopen every subscriber refetches everything.
const listeners = new Set<Listener>();
let source: EventSource | null = null;
let dropped = false;
const statusListeners = new Set<(dropped: boolean) => void>();

function setDropped(v: boolean) {
  if (dropped === v) return;
  dropped = v;
  statusListeners.forEach((l) => l(v));
}

function connect() {
  if (typeof EventSource === "undefined") return;
  const es = new EventSource("/api/stream");
  source = es;
  es.onopen = () => {
    if (!dropped) return;
    setDropped(false);
    listeners.forEach((l) => l.onReconnect());
  };
  es.onerror = () => {
    setDropped(true); // the browser retries on its own (server sends `retry: 3000`)
  };
  es.onmessage = (m: MessageEvent) => {
    let e: StreamEvent;
    try {
      e = JSON.parse(String(m.data)) as StreamEvent;
    } catch {
      return;
    }
    listeners.forEach((l) => l.onEvent(e));
  };
}

export function subscribe(l: Listener): () => void {
  listeners.add(l);
  if (listeners.size === 1) connect();
  return () => {
    listeners.delete(l);
    if (listeners.size === 0 && source) {
      source.close();
      source = null;
      setDropped(false);
    }
  };
}

/** True while the shared stream has dropped and the browser is reconnecting. */
export function useStreamStatus(): boolean {
  const [v, setV] = useState(dropped);
  useEffect(() => {
    setV(dropped);
    statusListeners.add(setV);
    return () => { statusListeners.delete(setV); };
  }, []);
  return v;
}

/** Low-level hook: run callbacks on stream events / reconnects while mounted. */
export function useStream(onEvent: (e: StreamEvent) => void, onReconnect: () => void): void {
  const ev = useRef(onEvent);
  const rc = useRef(onReconnect);
  ev.current = onEvent;
  rc.current = onReconnect;
  useEffect(() => subscribe({ onEvent: (e) => ev.current(e), onReconnect: () => rc.current() }), []);
}

export interface Live<T> {
  data: T | undefined;
  error: Error | undefined;
  /** True only until the first result (or error) arrives; refetches keep the old data on screen. */
  loading: boolean;
  reload: () => void;
}

/**
 * Fetch on mount / when `deps` change, then refetch when the stream reports an event (only for `filter.taskId`
 * when given) and on reconnect. Stale responses are dropped.
 */
export function useLive<T>(
  fetcher: () => Promise<T>, deps: unknown[], filter?: { taskId?: string; debounceMs?: number },
): Live<T> {
  const [state, setState] = useState<{ data?: T; error?: Error }>({});
  const seq = useRef(0);
  const fetchRef = useRef(fetcher);
  fetchRef.current = fetcher;

  const retry = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const reload = useCallback((): void => {
    clearTimeout(retry.current);
    const mine = ++seq.current;
    fetchRef.current().then(
      (data) => {
        if (mine === seq.current) setState({ data });
      },
      (err: unknown) => {
        if (mine !== seq.current) return;
        setState((s) => ({ ...s, error: err instanceof Error ? err : new Error(String(err)) }));
        // 503 = the engine is still starting: transient, retry quietly.
        if (err instanceof ApiError && err.status === 503) retry.current = setTimeout(reload, 2000);
      },
    );
  }, []);

  useEffect(() => {
    setState({});
    reload();
    return () => {
      seq.current++;
      clearTimeout(retry.current);
      clearTimeout(debounce.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  // Optional trailing debounce for stream-triggered refetches (shell-level hooks: avoids request storms).
  const debounce = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const debounceMs = filter?.debounceMs ?? 0;
  const soon = (): void => {
    if (debounceMs <= 0) { reload(); return; }
    clearTimeout(debounce.current);
    debounce.current = setTimeout(reload, debounceMs);
  };
  const taskId = filter?.taskId;
  useStream(
    (e) => {
      if (taskId === undefined || e.taskId === taskId) soon();
    },
    soon,
  );

  return { data: state.data, error: state.error, loading: state.data === undefined && state.error === undefined, reload };
}
