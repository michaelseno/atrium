// Single source for role vocabulary (spec §7.1).

export interface RoleInfo { role: string; name: string; initials: string; description: string; verb: string }

export const ROLES: RoleInfo[] = [
  { role: "coordinator", name: "Coordinator", initials: "CO", verb: "is summarising",
    description: "Turns blockers into one clear question for you and writes the release summary you approve." },
  { role: "po", name: "Product owner", initials: "PO", verb: "is refining the spec",
    description: "Chats with you to turn your idea into a clear spec with acceptance criteria." },
  { role: "architect", name: "Architect", initials: "AR", verb: "is planning subtasks",
    description: "Designs the change and splits it into small, ordered subtasks." },
  { role: "uiux", name: "UI/UX designer", initials: "UX", verb: "is writing the design spec",
    description: "Writes the design spec when the work changes what you see on screen." },
  { role: "dev-backend", name: "Backend dev", initials: "BE", verb: "is writing code",
    description: "Writes server-side code and tests for a subtask, then commits it." },
  { role: "dev-frontend", name: "Frontend dev", initials: "FE", verb: "is writing code",
    description: "Writes interface code and tests for a subtask, then commits it." },
  { role: "design-reviewer", name: "Design reviewer", initials: "DR", verb: "is reviewing the design",
    description: "Checks UI subtasks against the design spec and asks for fixes." },
  { role: "security-reviewer", name: "Security reviewer", initials: "SR", verb: "is reviewing security",
    description: "Reviews subtasks that touch security and asks for fixes." },
  { role: "qa", name: "QA", initials: "QA", verb: "is running tests",
    description: "Runs your project's tests on every subtask, and once more on the whole change." },
  { role: "quality-reviewer", name: "Quality reviewer", initials: "QR", verb: "is checking the finished work",
    description: "Checks the finished work against the acceptance criteria before you see it." },
  { role: "release-manager", name: "Release manager", initials: "RM", verb: "is preparing the pull request",
    description: "Prepares the branch and writes the pull request title and description." },
];

const BY_ROLE = new Map(ROLES.map((r) => [r.role, r]));

const titleCase = (s: string) => s.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

export function roleInfo(role: string | null | undefined): RoleInfo {
  const r = role ?? "";
  if (r === "owner") return { role: r, name: "You", initials: "You", description: "", verb: "" };
  const known = BY_ROLE.get(r);
  if (known) return known;
  const name = r ? titleCase(r) : "Agent";
  return { role: r, name, initials: (r || "ag").replace(/[^a-z0-9]/gi, "").slice(0, 2).toUpperCase(), description: "", verb: "is working" };
}

export const roleName = (role: string | null | undefined): string => roleInfo(role).name;

const MODE_LABELS: Record<string, string> = {
  refine: "Refining", work: "Work", answer: "Answering", final: "Final check", replan: "Re-planning",
  summarize_blocker: "Summarising blocker", release_summary: "Release summary",
};
export const modeLabel = (mode: string | undefined): string => (mode ? (MODE_LABELS[mode] ?? mode.replace(/_/g, " ")) : "");

/**
 * Steps a subtask walks through. Interim client mirror of `pipelines/sdlc.json` (v2) `subtask.steps`:
 * dev-{area}, design-reviewer when tagged "ui", security-reviewer when tagged "security", then qa.
 * Replace with the server's `currentRole` once the API supplies it (spec §14.4).
 */
export function subtaskSteps(area: string, tags: readonly string[] | undefined): string[] {
  const t = tags ?? [];
  return [
    `dev-${area}`,
    ...(t.includes("ui") ? ["design-reviewer"] : []),
    ...(t.includes("security") ? ["security-reviewer"] : []),
    "qa",
  ];
}

export const AREA_LABEL: Record<string, string> = { backend: "Backend", frontend: "Frontend" };
