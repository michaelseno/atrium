import * as api from "../api";
import { Async } from "../components/Async";
import { DecisionCard } from "../components/DecisionCard";
import { useLive } from "../useStream";

export function Inbox() {
  const decisions = useLive(api.listOpenDecisions, []);
  const tasks = useLive(api.listTasks, []);
  const branches = new Map((tasks.data ?? []).map((t) => [t.id, t.branch]));

  return (
    <section aria-labelledby="inbox-title">
      <h1 id="inbox-title">Inbox</h1>
      <Async res={decisions}>
        {(list) =>
          list.length === 0 ? (
            <div className="empty"><p>Nothing needs you right now.</p></div>
          ) : (
            <div className="inbox-list">
              {list.map((d) => (
                <DecisionCard key={d.id} decision={d} branch={branches.get(d.taskId)} onDone={decisions.reload} />
              ))}
            </div>
          )
        }
      </Async>
    </section>
  );
}
