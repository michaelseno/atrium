/** Local HH:MM (24h), e.g. "15:00". */
export function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export const STAGES: { stage: import("./api").TaskStage; label: string }[] = [
  { stage: "refining", label: "Refining" },
  { stage: "planning", label: "Planning" },
  { stage: "building", label: "Building" },
  { stage: "final_review", label: "Final review" },
  { stage: "awaiting_approval", label: "Awaiting approval" },
  { stage: "releasing", label: "Releasing" },
  { stage: "pr_opened", label: "PR opened" },
  { stage: "cancelled", label: "Cancelled" },
];

export const CLI_REGISTER = 'npm run atrium -- project add <path> --test "<cmd>"';
