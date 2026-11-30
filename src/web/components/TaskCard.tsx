import { Link } from "react-router-dom";
import type { Task } from "../api";
import { nowLine, roleForTask } from "../nowline";
import { useShell } from "../shell/ShellContext";
import { useNow } from "../useNow";
import { NowLine } from "./NowLine";
import { RoleAvatar } from "./RoleAvatar";
import { StatusPill, type Status } from "./StatusPill";
import { StepProgress } from "./StepProgress";

const STAGE_WORD: Record<string, string> = {
  refining: "Refining", planning: "Planning", building: "Building", final_review: "Final QA",
  awaiting_approval: "Awaiting approval", releasing: "Releasing", pr_opened: "PR opened", cancelled: "Cancelled",
};

export const taskHref = (t: Task): string => (t.stage === "refining" ? `/tasks/${t.id}/refine` : `/tasks/${t.id}`);

/** Title, project, status, 6-step bar and NowLine for one task (Home, Tasks). */
export function TaskCard({ task }: { task: Task }) {
  const { projects, activity, needsYou } = useShell();
  const now = useNow();
  const item = needsYou.byTask.get(task.id);
  const project = projects.data?.find((p) => p.id === task.projectId);
  const role = roleForTask(activity.data, task.id);
  const word = STAGE_WORD[task.stage] ?? task.stage;
  const [status, label]: [Status, string] =
    item ? ["needs", "Needs you"]
      : task.stage === "pr_opened" ? ["done", word]
        : task.stage === "cancelled" ? ["idle", word]
          : role ? [role.state as Status, word]
            : ["idle", word];
  const line = nowLine({ task, item, activity: activity.data, activityFailed: !!activity.error && !activity.data, now });
  return (
    <article className="card task-card" aria-labelledby={`tc-${task.id}`} data-task={task.id}>
      <div className="spread" style={{ alignItems: "flex-start" }}>
        <div className="stack" style={{ gap: 2, minWidth: 0, flex: "1 1 200px" }}>
          <h3 id={`tc-${task.id}`} className="task-card-title"><Link to={taskHref(task)}>{task.title}</Link></h3>
          <p className="small muted">{project?.name ?? "Unknown project"}</p>
        </div>
        <div className="row">
          {role && <RoleAvatar role={role.role} size="sm" ring={role.state === "idle" ? undefined : role.state} labelled />}
          <StatusPill status={status} label={label} />
        </div>
      </div>
      <StepProgress stage={task.stage} needsYou={!!item} />
      <NowLine now={line} compact />
      {task.warning && (
        <p className="warn-line"><span aria-hidden="true">⚠ </span>Needs attention<span className="visually-hidden">: {task.warning}</span></p>
      )}
    </article>
  );
}
