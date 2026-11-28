import { useEffect, useRef } from "react";
import { Link, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { listOpenDecisions } from "./api";
import { Header } from "./components/Header";
import { Board } from "./pages/Board";
import { Inbox } from "./pages/Inbox";
import { NewIdea } from "./pages/NewIdea";
import { Projects } from "./pages/Projects";
import { Refinement } from "./pages/Refinement";
import { TaskDetail } from "./pages/TaskDetail";

/** Land on the Inbox once per session start when decisions are open, unless the user already navigated. */
function useLandingRedirect() {
  const loc = useLocation();
  const navigate = useNavigate();
  const first = useRef(loc.key);
  const moved = useRef(false);
  if (loc.key !== first.current) moved.current = true;
  useEffect(() => {
    if (loc.pathname !== "/") return;
    let live = true;
    listOpenDecisions().then(
      (d) => { if (live && d.length > 0 && !moved.current) navigate("/inbox", { replace: true }); },
      () => { /* the Header shows API errors; just stay on the board */ },
    );
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

export function App() {
  useLandingRedirect();
  return (
    <>
      <a href="#main" className="skip-link">Skip to content</a>
      <Header />
      <main id="main" tabIndex={-1}>
        <Routes>
          <Route path="/" element={<Board />} />
          <Route path="/new" element={<NewIdea />} />
          <Route path="/projects" element={<Projects />} />
          <Route path="/inbox" element={<Inbox />} />
          <Route path="/tasks/:id/refine" element={<Refinement />} />
          <Route path="/tasks/:id" element={<TaskDetail />} />
          <Route path="*" element={<section><h1>Not found</h1><p><Link to="/">Back to the board</Link></p></section>} />
        </Routes>
      </main>
    </>
  );
}
