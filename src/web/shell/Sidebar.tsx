import { useEffect, useRef, useState } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";
import { inDocumentOrder } from "../components/Dialog";
import { Icon, type IconName } from "../components/icons";
import { useShell } from "./ShellContext";
import { ThemeToggle } from "./ThemeToggle";
import { UsageMeters } from "./UsageMeters";

const badgeText = (n: number) => (n > 9 ? "9+" : String(n));

export function useNeedsCount(): number | null {
  const { needsYou } = useShell();
  return needsYou.loaded && !needsYou.error ? needsYou.items.length : null;
}

function Brand() {
  return (
    <Link to="/" className="brand">
      <span className="brand-mark"><Icon name="brand" size={18} /></span>
      Atrium
    </Link>
  );
}

function NavItems({ onNavigate }: { onNavigate?: () => void }) {
  const count = useNeedsCount();
  const items: { to: string; label: string; icon: IconName; end?: boolean }[] = [
    { to: "/", label: "Home", icon: "home", end: true },
    { to: "/needs-you", label: "Needs you", icon: "inbox" },
    { to: "/tasks", label: "Tasks", icon: "list" },
    { to: "/agents", label: "Agents", icon: "users" },
    { to: "/projects", label: "Projects", icon: "folder" },
  ];
  return (
    <ul className="nav-list">
      {items.map((it) => {
        const isNeeds = it.to === "/needs-you";
        const n = isNeeds && count ? count : 0;
        return (
          <li key={it.to}>
            <NavLink
              to={it.to} end={it.end} className="nav-link" onClick={onNavigate}
              aria-label={n > 0 ? `Needs you, ${n} ${n === 1 ? "item" : "items"}` : undefined}
            >
              <span className="nav-label"><Icon name={it.icon} />{it.label}</span>
              {n > 0 && <span className="count-badge" aria-hidden="true">{badgeText(n)}</span>}
            </NavLink>
          </li>
        );
      })}
    </ul>
  );
}

function NewIdeaLink({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <Link to="/?focus=idea" className="btn btn-primary btn-lg btn-full" onClick={onNavigate}>
      <Icon name="plus" />New idea
    </Link>
  );
}

export function Sidebar() {
  return (
    <nav aria-label="Main" className="sidebar">
      <Brand />
      <NewIdeaLink />
      <NavItems />
      <div className="sidebar-spacer" />
      <UsageMeters />
      <ThemeToggle />
    </nav>
  );
}

const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** Below 1024 px: top bar with brand, Needs you shortcut and a Menu button that opens a modal drawer. */
export function TopBar() {
  const [open, setOpen] = useState(false);
  const menuBtn = useRef<HTMLButtonElement>(null);
  const drawer = useRef<HTMLDivElement>(null);
  const count = useNeedsCount();
  const loc = useLocation();
  // Focus returns to Menu only when the drawer is dismissed (Esc, close button, backdrop); after navigation the new
  // page's h1 takes focus instead.
  const refocus = useRef(false);
  const dismiss = () => { refocus.current = true; setOpen(false); };
  const closeForNav = () => { refocus.current = false; setOpen(false); };
  useEffect(() => { closeForNav(); }, [loc.key]);

  useEffect(() => {
    if (!open) return;
    const node = drawer.current!;
    node.querySelector<HTMLElement>(FOCUSABLE)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); dismiss(); return; }
      if (e.key !== "Tab") return;
      const els = inDocumentOrder(node.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (els.length === 0) return;
      const first = els[0]!;
      const last = els[els.length - 1]!;
      const active = document.activeElement;
      if (!node.contains(active)) { e.preventDefault(); first.focus(); }
      else if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      if (refocus.current) menuBtn.current?.focus();
      refocus.current = false;
    };
  }, [open]);

  const n = count ?? 0;
  return (
    <>
      <header className="topbar">
        <Brand />
        <div className="topbar-actions">
          <Link to="/needs-you" className="icon-btn" aria-label={n > 0 ? `Needs you, ${n} ${n === 1 ? "item" : "items"}` : "Needs you"}>
            <Icon name="inbox" size={18} />
            {n > 0 && <span className="count-badge" aria-hidden="true">{badgeText(n)}</span>}
          </Link>
          <button ref={menuBtn} type="button" className="icon-btn" aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(true)}>
            <Icon name="menu" size={18} />Menu
          </button>
        </div>
      </header>
      {open && (
        <>
          <div className="drawer-backdrop" onMouseDown={dismiss} />
          <div ref={drawer} className="drawer" role="dialog" aria-modal="true" aria-label="Menu">
            <div className="spread">
              <Brand />
              <button type="button" className="icon-btn" aria-label="Close menu" onClick={dismiss}><Icon name="x" size={18} /></button>
            </div>
            <NewIdeaLink onNavigate={closeForNav} />
            <nav aria-label="Main"><NavItems onNavigate={closeForNav} /></nav>
            <UsageMeters />
            <ThemeToggle />
          </div>
        </>
      )}
    </>
  );
}
