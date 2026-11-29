import { useEffect, useState } from "react";

/** matchMedia as state; false where matchMedia is unavailable (e.g. tests without a stub). */
export function useMediaQuery(query: string): boolean {
  const get = () => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(query).matches : false);
  const [matches, setMatches] = useState(get);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(query);
    const on = () => setMatches(mql.matches);
    on();
    mql.addEventListener?.("change", on);
    return () => mql.removeEventListener?.("change", on);
  }, [query]);
  return matches;
}

/** Below 1024 px the sidebar becomes a top bar + drawer and Refinement uses tabs. */
export const NARROW = "(max-width: 1023px)";
