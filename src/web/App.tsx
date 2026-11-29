import { Link, Navigate, Route, Routes } from "react-router-dom";
import { PageTitle } from "./components/PageTitle";
import { Agents } from "./pages/Agents";
import { Home } from "./pages/Home";
import { NeedsYou } from "./pages/NeedsYou";
import { Projects } from "./pages/Projects";
import { Refinement } from "./pages/Refinement";
import { TaskDetail } from "./pages/TaskDetail";
import { Tasks } from "./pages/Tasks";
import { AppLayout } from "./shell/Layout";
import { ShellProvider } from "./shell/ShellContext";

function NotFound() {
  return (
    <section className="page-head">
      <PageTitle doc="Not found">Not found</PageTitle>
      <p className="lede">This page doesn't exist.</p>
      <p><Link to="/">Go to Home</Link></p>
    </section>
  );
}

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/" element={<Home />} />
      <Route path="/needs-you" element={<NeedsYou />} />
      <Route path="/inbox" element={<Navigate to="/needs-you" replace />} />
      <Route path="/new" element={<Navigate to="/?focus=idea" replace />} />
      <Route path="/tasks" element={<Tasks />} />
      <Route path="/tasks/:id/refine" element={<Refinement />} />
      <Route path="/tasks/:id" element={<TaskDetail />} />
      <Route path="/agents" element={<Agents />} />
      <Route path="/projects" element={<Projects />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}

export function App() {
  return (
    <ShellProvider>
      <AppLayout>
        <AppRoutes />
      </AppLayout>
    </ShellProvider>
  );
}
