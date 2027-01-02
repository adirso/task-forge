import type { ProjectManagementPolicy, ProjectMember } from "@taskforge/contracts";

type AgentField = "managerAgentId" | "implementerAgentId" | "reviewerAgentId";
const FIELDS: Array<{ field: AgentField; label: string }> = [
  { field: "managerAgentId", label: "Manager" },
  { field: "implementerAgentId", label: "Implementer" },
  { field: "reviewerAgentId", label: "Reviewer" },
];

export function ManagementSettings({ agents, policy, workflowEnabled, onChange }: {
  agents: ProjectMember[];
  policy: ProjectManagementPolicy | null;
  workflowEnabled: boolean;
  onChange: (policy: ProjectManagementPolicy | null) => void;
}) {
  const missing = !workflowEnabled ? "Enable the agent workflow first." : agents.length < 3 ? "Add at least three agents to this project first: a manager, an implementer, and a reviewer." : null;
  return (
    <section className="dependency-policy-setting">
      <strong>One Above All</strong>
      <label><input aria-label="Manage this project with One Above All" type="checkbox" checked={Boolean(policy)} disabled={!policy && Boolean(missing)} onChange={(event) => onChange(event.target.checked ? { managerAgentId: "", implementerAgentId: "", reviewerAgentId: "", maxActiveTasks: 1 } : null)} /> Let One Above All run the active phase</label>
      {missing && <small>{missing}</small>}
      {policy && <div className="agent-workflow-options">
        {FIELDS.map(({ field, label }) => {
          const taken = FIELDS.filter((other) => other.field !== field).map((other) => policy[other.field]);
          return <label key={field}>{label}<select aria-label={`One Above All ${label.toLowerCase()}`} required value={policy[field]} onChange={(event) => onChange({ ...policy, [field]: event.target.value })}>
            <option value="" disabled>Choose an agent</option>
            {policy[field] && !agents.some((agent) => agent.id === policy[field]) && <option value={policy[field]}>Unavailable agent</option>}
            {agents.map((agent) => <option key={agent.id} value={agent.id} disabled={taken.includes(agent.id)}>{agent.name}</option>)}
          </select></label>;
        })}
        <label><input type="checkbox" checked={policy.preferDisjointFiles ?? false} onChange={event => onChange({ ...policy, preferDisjointFiles: event.target.checked })} />Prefer ready tasks without file overlaps</label>
        <label>Tasks at once<input aria-label="One Above All tasks at once" type="number" min={1} max={10} required value={policy.maxActiveTasks || ""} onChange={(event) => onChange({ ...policy, maxActiveTasks: Number(event.target.value) })} /></label>
      </div>}
      <small>{policy ? "Unassigned Backlog tasks in the active phase start by themselves, in priority order. Fixes go back to the implementer and re-reviews to the reviewer. The manager is the agent the service signs in as. You still approve merges." : "Off by default. The service starts Backlog tasks in the active phase and hands them between your implementer and reviewer."}</small>
    </section>
  );
}
