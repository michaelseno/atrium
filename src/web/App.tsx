import { Link, Route, Routes } from "react-router-dom";
import { Header } from "./components/Header";
import { Board } from "./pages/Board";
import { Inbox } from "./pages/Inbox";
import { NewIdea } from "./pages/NewIdea";
import { Projects } from "./pages/Projects";
import { Refinement } from "./pages/Refinement";
import { TaskDetail } from "./pages/TaskDetail";

export function App() {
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
