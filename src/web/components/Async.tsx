import type { ReactNode } from "react";
import type { Live } from "../useStream";

/** Shared loading / error wrapper. Renders `children(data)` once data exists (stale data stays during refetch). */
export function Async<T>({ res, children }: { res: Live<T>; children: (data: T) => ReactNode }) {
  if (res.data !== undefined) return <>{children(res.data)}</>;
  if (res.error) {
    return (
      <div role="alert" className="notice notice-error">
        <p>Could not load: {res.error.message}</p>
        <button type="button" className="btn" onClick={res.reload}>Retry</button>
      </div>
    );
  }
  return <p role="status" className="muted">Loading…</p>;
}
