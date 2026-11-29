import { useEffect, useRef, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { useShell } from "../shell/ShellContext";

/**
 * The page h1. Takes focus after a route change (spec §8.1) and sets the document title ("{Page} · Atrium").
 */
export function PageTitle({ children, doc, className, visuallyHidden = false, id }: {
  children: ReactNode; doc: string; className?: string; visuallyHidden?: boolean; id?: string;
}) {
  const ref = useRef<HTMLHeadingElement>(null);
  const { focusPending } = useShell();
  const loc = useLocation();
  useEffect(() => {
    document.title = `${doc} · Atrium`;
  }, [doc]);
  useEffect(() => {
    if (focusPending.current && ref.current) {
      focusPending.current = false;
      ref.current.focus({ preventScroll: false });
    }
  }, [loc.pathname, focusPending]);
  return (
    <h1 ref={ref} tabIndex={-1} id={id} className={[className, visuallyHidden ? "visually-hidden" : ""].filter(Boolean).join(" ") || undefined}>
      {children}
    </h1>
  );
}
