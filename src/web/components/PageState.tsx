import type { ReactNode } from "react";
import { ApiError } from "../api";
import type { Live } from "../useStream";

export const isStarting = (e: unknown): boolean => e instanceof ApiError && e.status === 503;
export const isNotFound = (e: unknown): boolean => e instanceof ApiError && e.status === 404;

/** Static skeleton blocks shaped like the final layout (no shimmer). */
export function Skeleton({ lines = 0, blocks = 1 }: { lines?: number; blocks?: number }) {
  return (
    <div className="stack" aria-hidden="true">
      {Array.from({ length: blocks }, (_, i) => <div key={`b${i}`} className="skeleton skeleton-block" />)}
      {Array.from({ length: lines }, (_, i) => <div key={`l${i}`} className="skeleton skeleton-line" style={{ width: `${90 - i * 12}%` }} />)}
    </div>
  );
}

export function ErrorCard({ thing, error, onRetry }: { thing: string; error: Error; onRetry: () => void }) {
  return (
    <div role="alert" className="notice notice-error">
      <p className="notice-text">Couldn't load {thing}. {error.message}</p>
      <button type="button" className="btn" onClick={onRetry}>Retry</button>
    </div>
  );
}

export function StartingNote() {
  return <p role="status" className="notice notice-waiting">Atrium is starting up — this page refreshes by itself.</p>;
}

/**
 * Loading / error / starting wrapper (spec §13.1). Stale data stays on screen during refetches; a refetch error with
 * data present shows a small inline line instead of replacing the content.
 */
export function PageState<T>({ res, thing, skeleton, notFound, children }: {
  res: Live<T>; thing: string; skeleton?: ReactNode; notFound?: ReactNode; children: (data: T) => ReactNode;
}) {
  if (res.data !== undefined) {
    return (
      <>
        {res.error && !isStarting(res.error) && (
          <p role="alert" className="small muted">
            Couldn't refresh — showing last known data.{" "}
            <button type="button" className="btn-link" onClick={res.reload}>Retry</button>
          </p>
        )}
        {children(res.data)}
      </>
    );
  }
  if (isStarting(res.error)) return <StartingNote />;
  if (res.error && notFound && isNotFound(res.error)) return <>{notFound}</>;
  if (res.error) return <ErrorCard thing={thing} error={res.error} onRetry={res.reload} />;
  return (
    <div aria-busy="true">
      <p role="status" className="visually-hidden">Loading {thing}…</p>
      {skeleton ?? <Skeleton lines={3} />}
    </div>
  );
}
