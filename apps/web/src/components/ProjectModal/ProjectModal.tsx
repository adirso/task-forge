import { useState, type FormEvent } from "react";
import { Archive, ArchiveRestore, X } from "lucide-react";
import { DEFAULT_AGENT_WORKFLOW, DEFAULT_DEPENDENCY_RESOLUTION_STATUSES, DEFAULT_PROJECT_REVIEW_POLICY, TASK_STATUSES, type AgentWorkflow, type DependencyResolutionStatus, type Project, type ProjectEscalationPolicy, type ProjectManagementPolicy, type ProjectReviewPolicy, type TaskStatus } from "@taskforge/contracts";
import { canAutoFocusField } from "../../lib/pointer";
import { statusMeta } from "../../lib/ui";

import type { ProjectFormInput, ProjectModalProps } from "./types";
import { ManagementSettings } from "./parts/ManagementSettings";
import styles from "./ProjectModal.module.css";

export function ProjectModal({ project, projects = [], sourceProjects = projects, onClose, onSave, onEnableWorkflow, onToggleArchive }: ProjectModalProps) {
  const [sourceProjectId, setSourceProjectId] = useState("");
  const [name, setName] = useState(project?.name ?? "");
  const [key, setKey] = useState(project?.key ?? "");
  const [keyEdited, setKeyEdited] = useState(false);
  const [description, setDescription] = useState(project?.description ?? "");
  const [repoUrl, setRepoUrl] = useState(project?.repoUrl ?? "");
  const [localRepoPath, setLocalRepoPath] = useState(project?.localRepoPath ?? "");
  const [color, setColor] = useState(project?.color ?? "#6554C0");
  const [availableStatuses, setAvailableStatuses] = useState<TaskStatus[]>(project?.availableStatuses ?? [...TASK_STATUSES]);
  const [defaultStatus, setDefaultStatus] = useState<TaskStatus>(project?.defaultStatus ?? "TODO");
  const [hiddenEmptyStatuses, setHiddenEmptyStatuses] = useState<TaskStatus[]>(project?.hiddenEmptyStatuses ?? project?.availableStatuses ?? [...TASK_STATUSES]);
  const [agentWorkflow, setAgentWorkflow] = useState<AgentWorkflow | null>(project?.agentWorkflow ?? null);
  const [mergeTarget, setMergeTarget] = useState<"main" | "phase">(project?.mergeTarget ?? "main");
  const [dependencyResolutionStatuses, setDependencyResolutionStatuses] = useState<DependencyResolutionStatus[]>(project?.dependencyResolutionStatuses ?? [...DEFAULT_DEPENDENCY_RESOLUTION_STATUSES]);
  const [reviewPolicy, setReviewPolicy] = useState<ProjectReviewPolicy>(project?.reviewPolicy ?? { ...DEFAULT_PROJECT_REVIEW_POLICY, allowedReviewerAgentIds: [] });
  const [escalationPolicy, setEscalationPolicy] = useState<ProjectEscalationPolicy | null>(project?.escalationPolicy ?? null);
  const [managementPolicy, setManagementPolicy] = useState<ProjectManagementPolicy | null>(project?.managementPolicy ?? null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const agents = project?.members?.filter((member) => member.kind === "AGENT") ?? [];
  function suggestedKey(value: string) {
    const base = value.replace(/[^A-Za-z0-9]/g, "").slice(0, 3).toUpperCase() || "NEW";
    const used = new Set(projects.map((item) => item.key.toUpperCase()));
    if (!used.has(base)) return base;
    for (let suffix = 2; suffix < 100; suffix += 1) {
      const candidate = `${base.slice(0, Math.max(1, 8 - String(suffix).length))}${suffix}`;
      if (!used.has(candidate)) return candidate;
    }
    return `${base.slice(0, 7)}9`;
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (escalationPolicy && !escalationPolicy.agentId && !escalationPolicy.model) { setError("Choose an escalation agent, a model, or both"); return; }
    setSaving(true); setError("");
    try { await onSave({ name, key, description, repoUrl: repoUrl || null, localRepoPath: localRepoPath.trim() || null, color, ...(project ? { availableStatuses, defaultStatus, agentWorkflow, hiddenEmptyStatuses, mergeTarget, dependencyResolutionStatuses, reviewPolicy, escalationPolicy, managementPolicy } : sourceProjectId ? { sourceProjectId } : {}) }); onClose(); }
    catch (err) { setError(err instanceof Error ? err.message : `Could not ${project ? "update" : "create"} project`); }
    finally { setSaving(false); }
  }

  return (
    <div className={`modal-backdrop ${styles.root}`} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <form className={`project-modal${project ? " project-modal-wide" : ""}`} role="dialog" aria-modal="true" aria-labelledby="project-modal-title" onSubmit={submit}>
        <header>
          <div className="modal-header-copy">
            <span className="modal-kicker">{project ? "Project settings" : "New workspace"}</span>
            <h2 id="project-modal-title">{project ? "Edit project" : "Create a project"}</h2>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close"><X /></button>
        </header>
        <div className="modal-body">
          <p>{project ? "Update the project details shown to your team." : "Use a short key to create readable task IDs, such as WEB-42."}</p>
          <div className={`project-modal-grid${project ? " has-side" : ""}`}>
            <div className="project-modal-main">
              {!project && <label>Based on project<select value={sourceProjectId} onChange={(event) => setSourceProjectId(event.target.value)}><option value="">Start from scratch</option>{sourceProjects.map((source) => <option key={source.id} value={source.id}>{source.name} ({source.key})</option>)}</select><small>Copy members, roles, automations, and workflow settings. The source owner remains owner. Tasks and history are not copied. Requires source owner or administrator access.</small></label>}
              <div className="project-form-row"><label>Project name<input autoFocus={canAutoFocusField()} value={name} onChange={(e) => { const nextName = e.target.value; setName(nextName); if (!keyEdited && !project) setKey(suggestedKey(nextName)); }} placeholder="Website launch" required /></label><label>Key<input value={key} onChange={(e) => { setKeyEdited(true); setKey(e.target.value.replace(/[^A-Za-z0-9]/g, "").toUpperCase()); }} placeholder="WEB" minLength={2} maxLength={8} required disabled={Boolean(project)} /></label></div>
              <label>Description<textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={3} placeholder="What is this project trying to achieve?" /></label>
              <label>Repository URL <span className="optional">Optional</span><input type="text" placeholder="HTTPS, ssh:// or git@host:owner/repo.git" value={repoUrl} onChange={(e) => setRepoUrl(e.target.value)} /></label>
              <label>Local Smithy repository path <span className="optional">Optional</span><input value={localRepoPath} onChange={(e) => setLocalRepoPath(e.target.value)} placeholder="/Users/me/Development/task-forge" /><small>Leave blank to let Smithy clone the repository URL. The Smithy machine needs Git access to the repository.</small></label>
              <label>Project color<input type="color" value={color} onChange={(e) => setColor(e.target.value)} /></label>
              {project && <label>Merge target<select aria-label="Merge target" value={mergeTarget} onChange={(event) => setMergeTarget(event.target.value as "main" | "phase")}><option value="main">Main / master branch</option><option value="phase">Phase branch</option></select><small>Task pull requests target main by default. Phase mode uses a dedicated branch per phase and enables a guarded merge to main after completion.</small></label>}
              {project && <section className="dependency-policy-setting"><strong>Dependency completion</strong><label><input aria-label="Cancelled tasks satisfy dependencies" type="checkbox" checked={dependencyResolutionStatuses.includes("CANCELLED")} onChange={(event) => setDependencyResolutionStatuses(event.target.checked ? ["DONE", "CANCELLED"] : ["DONE"])} /> Cancelled tasks satisfy dependencies</label><small>DONE always unblocks dependent work. Choose whether cancellation also counts as an accepted terminal state.</small></section>}
              {project && <section className="dependency-policy-setting"><strong>Review policy</strong>
                <fieldset>
                  <legend>Protected paths</legend>
                  <small>Use * within a name and ** across folders. Matching rules combine named reviewers and use the highest extra count.</small>
                  {reviewPolicy.protectedPaths?.map((rule, index, rules) => {
                    const update = (change: Partial<typeof rule>) => setReviewPolicy({ ...reviewPolicy, protectedPaths: rules.map((item, i) => i === index ? { ...item, ...change } : item) });
                    return <fieldset key={index}>
                      <label>Path pattern<input required value={rule.pattern} onChange={e => update({ pattern: e.target.value })} /></label>
                      <label>Extra reviewers<input type="number" min="0" max="9" value={rule.additionalReviewers ?? ""} onChange={e => update({ additionalReviewers: Number(e.target.value) || undefined })} /></label>
                      <label>Required reviewer<select value={rule.reviewerAgentId ?? ""} onChange={e => update({ reviewerAgentId: e.target.value || undefined })}>
                        <option value="">Any eligible agent</option>
                        {project.members?.filter(m => m.kind === "AGENT").map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
                      </select></label>
                      <label><input type="checkbox" checked={!!rule.requireHuman} onChange={e => update({ requireHuman: e.target.checked })} /> Require owner or admin approval</label>
                      <button type="button" onClick={() => setReviewPolicy({ ...reviewPolicy, protectedPaths: rules.filter((_, i) => i !== index) })}>Remove rule</button>
                    </fieldset>;
                  })}
                  <button type="button" onClick={() => setReviewPolicy({ ...reviewPolicy, protectedPaths: [...reviewPolicy.protectedPaths ?? [], { pattern: "", requireHuman: true }] })}>Add rule</button>
                  {!reviewPolicy.protectedPaths?.length && <button type="button" onClick={() => setReviewPolicy({ ...reviewPolicy, protectedPaths: ["**/*auth*/**", "**/*auth*", "**/migrations/**", "**/*migration*", ".github/workflows/**", "**/*sandbox*/**", "**/*sandbox*", "**/*credential*/**", "**/*credential*"].map(pattern => ({ pattern, requireHuman: true })) })}>Use suggested rules</button>}
                  {(["maxChangedFiles", "maxChangedLines"] as const).map(key => <label key={key}>{key === "maxChangedFiles" ? "Maximum files" : "Maximum lines added + deleted"}
                    <input type="number" min="1" placeholder="Unlimited" value={reviewPolicy[key] ?? ""} onChange={e => setReviewPolicy({ ...reviewPolicy, [key]: Number(e.target.value) || undefined })} />
                  </label>)}
                </fieldset><label><input aria-label="Require independent review" type="checkbox" checked={reviewPolicy.requireIndependentReview} onChange={(event) => setReviewPolicy({ ...reviewPolicy, requireIndependentReview: event.target.checked })} /> Require a reviewer other than the implementing agent</label>
                <label>Different AI provider
                  <select value={reviewPolicy.differentProvider ?? "off"} onChange={event => setReviewPolicy({ ...reviewPolicy, differentProvider: event.target.value as ProjectReviewPolicy["differentProvider"] })}>
                    <option value="off">Off</option>
                    <option value="prefer">Prefer</option>
                    <option value="require">Require</option>
                  </select>
                </label>
                <small>Prefer records a fallback to another agent. Require asks you for help if no different provider can be verified.</small>
                <label>Required reviewers<input aria-label="Required reviewer count" type="number" min={1} max={10} value={reviewPolicy.requiredReviewerCount} onChange={(event) => setReviewPolicy({ ...reviewPolicy, requiredReviewerCount: Number(event.target.value) })} /></label><div className="project-status-options">{project.members?.filter((member) => member.kind === "AGENT").map((agent) => <label key={agent.id} className={reviewPolicy.allowedReviewerAgentIds.includes(agent.id) ? "is-selected" : ""}><input aria-label={`Allowed reviewer: ${agent.name}`} type="checkbox" checked={reviewPolicy.allowedReviewerAgentIds.includes(agent.id)} onChange={() => setReviewPolicy({ ...reviewPolicy, allowedReviewerAgentIds: reviewPolicy.allowedReviewerAgentIds.includes(agent.id) ? reviewPolicy.allowedReviewerAgentIds.filter((id) => id !== agent.id) : [...reviewPolicy.allowedReviewerAgentIds, agent.id] })} />{agent.name}</label>)}</div><small>Leave every agent unchecked to allow any authorized agent member. Approvals are tied to the current head commit.</small></section>}
              {project && <section className="dependency-policy-setting"><strong>Fix escalation</strong>
                <label><input aria-label="Escalate fix runs" type="checkbox" checked={Boolean(escalationPolicy)} onChange={(event) => setEscalationPolicy(event.target.checked ? { agentId: null, model: null, afterFixRequests: 1 } : null)} /> Use a stronger agent or model after review requests changes</label>
                {escalationPolicy && <div className="agent-workflow-options">
                  <label>Agent<select aria-label="Escalation agent" value={escalationPolicy.agentId ?? ""} onChange={(event) => setEscalationPolicy({ ...escalationPolicy, agentId: event.target.value || null })}>
                    <option value="">Keep the normally routed agent</option>
                    {escalationPolicy.agentId && !agents.some((agent) => agent.id === escalationPolicy.agentId) && <option value={escalationPolicy.agentId}>Unavailable agent</option>}
                    {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
                  </select></label>
                  <label>Model<input aria-label="Escalation model" value={escalationPolicy.model ?? ""} maxLength={120} placeholder="Runner default" onChange={(event) => setEscalationPolicy({ ...escalationPolicy, model: event.target.value.trim() || null })} /></label>
                  <label>From fix request<input aria-label="Escalate from fix request" type="number" min={1} max={10} required value={escalationPolicy.afterFixRequests} onChange={(event) => setEscalationPolicy({ ...escalationPolicy, afterFixRequests: Number(event.target.value) })} /></label>
                </div>}
                <small>Off by default. The model is a label the Smithy runner maps to a command. If the target is unavailable, the fix uses normal routing and the task says why.</small></section>}
              {project && <ManagementSettings agents={agents} policy={managementPolicy} workflowEnabled={Boolean(agentWorkflow)} onChange={setManagementPolicy} />}
            </div>
            {project && <aside className="project-modal-side">
              <section className="project-status-settings">
                <div><strong>Task statuses</strong><span>Choose the statuses available on this project.</span></div>
                <div className="project-status-options">{TASK_STATUSES.map((status) => {
                  const checked = availableStatuses.includes(status);
                  return <label key={status} className={checked ? "is-selected" : ""}><input aria-label={`Available status: ${statusMeta[status].label}`} type="checkbox" checked={checked} onChange={() => {
                    if (checked && availableStatuses.length === 1) return;
                    const next = checked ? availableStatuses.filter((item) => item !== status) : TASK_STATUSES.filter((item) => item === status || availableStatuses.includes(item));
                    setAvailableStatuses(next);
                    setHiddenEmptyStatuses((items) => items.filter((item) => next.includes(item)));
                    if (!next.includes(defaultStatus)) setDefaultStatus(next[0]!);
                    if (agentWorkflow && Object.values(agentWorkflow).some((workflowStatus) => !next.includes(workflowStatus))) setAgentWorkflow(null);
                  }} /><span className={`status-dot ${statusMeta[status].tone}`} />{statusMeta[status].label}</label>;
                })}</div>
                <label>Default status for API-created tasks<select value={defaultStatus} onChange={(event) => setDefaultStatus(event.target.value as TaskStatus)}>{availableStatuses.map((status) => <option key={status} value={status}>{statusMeta[status].label}</option>)}</select><small>Used when an API request creates a task without a status.</small></label>
                <label>Hide empty status columns</label><div className="project-status-options">{availableStatuses.map((status) => <label key={status} className={hiddenEmptyStatuses.includes(status) ? "is-selected" : ""}><input aria-label={`Hide empty ${statusMeta[status].label}`} type="checkbox" checked={hiddenEmptyStatuses.includes(status)} onChange={() => setHiddenEmptyStatuses((items) => items.includes(status) ? items.filter((item) => item !== status) : [...items, status])} /><span className={`status-dot ${statusMeta[status].tone}`} />{statusMeta[status].label}</label>)}</div><small>Selected columns stay hidden while they have no tasks.</small>
              </section>
              <section className="project-status-settings">
                <div><strong>Agent workflow</strong><span>Configure the statuses Smithy uses for implementation and review handoffs.</span></div>
                {!agentWorkflow ? <button type="button" className="button button-secondary" disabled={enabling} onClick={async () => {
                  if (!onEnableWorkflow) { setAvailableStatuses([...TASK_STATUSES]); setDefaultStatus("TODO"); setAgentWorkflow({ ...DEFAULT_AGENT_WORKFLOW }); return; }
                  setEnabling(true);
                  try { await onEnableWorkflow(); onClose(); }
                  catch (err) { setError(err instanceof Error ? err.message : "Could not enable agent workflow"); }
                  finally { setEnabling(false); }
                }}>{enabling ? "Enabling…" : "Enable default agent workflow"}</button> : <div className="agent-workflow-options">
                  {(Object.keys(DEFAULT_AGENT_WORKFLOW) as Array<keyof AgentWorkflow>).map((role) => <label key={role}>{role.replace(/[A-Z]/g, (letter) => ` ${letter}`).replace(/^./, (letter) => letter.toUpperCase())}<select value={agentWorkflow[role]} onChange={(event) => setAgentWorkflow({ ...agentWorkflow, [role]: event.target.value as TaskStatus })}>{availableStatuses.map((status) => <option key={status} value={status}>{statusMeta[status].label}</option>)}</select></label>)}
                </div>}
              </section>
            </aside>}
          </div>
          {error && <div className="form-error">{error}</div>}
        </div>
        <footer>
          {project && onToggleArchive ? <button type="button" className="button button-secondary" onClick={onToggleArchive}>{project.archivedAt ? <><ArchiveRestore /> Restore project</> : <><Archive /> Archive project</>}</button> : <span />}
          <div>
            <button type="button" className="button button-secondary" onClick={onClose}>Cancel</button>
            <button className="button button-primary" disabled={saving}>{saving ? (project ? "Saving…" : "Creating…") : (project ? "Save changes" : "Create project")}</button>
          </div>
        </footer>
      </form>
    </div>
  );
}
