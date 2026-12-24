import { useState } from "react";
import { WidgetError } from "../../../../components/WidgetShell";
import { PERFORMANCE_METRICS, PERFORMANCE_RANGES, performanceRange, type PerformanceRange } from "../../../../lib/agentPerformance";
import { api } from "../../../../lib/api";
import { useWidgetQuery } from "../../../../lib/widgetQuery";
import type { AgentPerformanceProps } from "./types";
import styles from "./AgentPerformance.module.css";

type Group = "agents" | "models";

function Comparison({ projectId, range, group }: AgentPerformanceProps & { range: { from?: string; to?: string }; group: Group }) {
  const query = useWidgetQuery(() => api.agentPerformance(projectId, range));
  if (query.error) return <WidgetError message="Could not load agent performance." onRetry={query.reload} />;
  if (!query.data) return <p role="status">Loading agent performance…</p>;
  const { [group]: rows, uncreditedTasks } = query.data.performance;
  return (
    <>
      {rows.length === 0 ? <p className={styles.note}>No agent work was approved, finished, or run in this period.</p> : (
        <table className={styles.table}>
          <caption className={styles.hidden}>{group === "agents" ? "Agents" : "Models"} compared</caption>
          <thead>
            <tr><th scope="col">{group === "agents" ? "Agent" : "Model"}</th>{PERFORMANCE_METRICS.map((metric) => <th scope="col" key={metric.key}>{metric.label}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key ?? ""}>
                <th scope="row">{row.name ?? "Model not reported"}</th>
                {PERFORMANCE_METRICS.map((metric) => (
                  <td key={metric.key} data-label={metric.label}><strong className={metric.value(row) === "Unavailable" ? styles.missing : undefined}>{metric.value(row)}</strong><small>{metric.sample(row)}</small></td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {uncreditedTasks > 0 && <p className={styles.note}>{uncreditedTasks === 1 ? "1 other task was" : `${uncreditedTasks} other tasks were`} approved or finished by people, or with no clear agent, and not counted.</p>}
    </>
  );
}

export function AgentPerformance({ projectId }: AgentPerformanceProps) {
  const [group, setGroup] = useState<Group>("agents");
  const [period, setPeriod] = useState<PerformanceRange>("30");
  const [first, setFirst] = useState("");
  const [last, setLast] = useState("");
  const range = performanceRange(period, first, last);
  return (
    <section className={styles.root} aria-labelledby="agent-performance-title">
      <header className={styles.heading}>
        <div>
          <h3 id="agent-performance-title">Agent performance</h3>
          <p>Compare results before choosing who gets the next task. Small samples can mislead.</p>
        </div>
        <div className={styles.controls}>
          <label>Compare
            <select value={group} onChange={(event) => setGroup(event.target.value as Group)}><option value="agents">Agents</option><option value="models">Models</option></select>
          </label>
          <label>Period
            <select value={period} onChange={(event) => setPeriod(event.target.value as PerformanceRange)}>
              {Object.entries(PERFORMANCE_RANGES).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          {period === "custom" && (
            <>
              <label>From<input type="date" value={first} onChange={(event) => setFirst(event.target.value)} /></label>
              <label>To<input type="date" value={last} onChange={(event) => setLast(event.target.value)} /></label>
            </>
          )}
        </div>
      </header>
      {/* Remounting on a new range keeps a slow earlier response from replacing it. */}
      {range ? <Comparison key={`${range.from}/${range.to}`} projectId={projectId} range={range} group={group} /> : <div className="form-error" role="alert">The From date must not be after the To date.</div>}
      <details className={styles.definitions}>
        <summary>How this is measured</summary>
        <dl>
          {PERFORMANCE_METRICS.map((metric) => <div key={metric.key}><dt>{metric.label}</dt><dd>{metric.definition}</dd></div>)}
          <div><dt>Who gets credit</dt><dd>Each task counts once, for the agent and model whose work first went to review. That stays the same if the task is later escalated or reassigned. Failed runs count for whoever ran them. Without a recorded run, the agent that sent the task to review gets the credit and the model is not reported.</dd></div>
          <div><dt>Period</dt><dd>Tasks count on the day they were approved or finished, and runs on the day they ended.</dd></div>
        </dl>
      </details>
    </section>
  );
}
