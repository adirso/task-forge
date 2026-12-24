import { useState, type FormEvent } from "react";
import type { AgentBudget, AgentBudgetAction, AgentBudgetScope } from "@taskforge/contracts";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { WidgetError } from "../../../../components/WidgetShell";
import { BUDGET_ACTIONS, BUDGET_LIMITS, budgetForm, budgetInput, budgetProgress, budgetTotals, usageFigures } from "../../../../lib/agentUsage";
import { api } from "../../../../lib/api";
import { useWidgetQuery } from "../../../../lib/widgetQuery";
import type { UsageBudgetsProps } from "./types";
import styles from "./UsageBudgets.module.css";

interface Draft { editing: boolean; scope: AgentBudgetScope; scopeId: string; action: AgentBudgetAction; limits: ReturnType<typeof budgetForm> }
const SCOPES: Record<AgentBudgetScope, string> = { PROJECT: "Whole project", PHASE: "One phase", TASK: "One task" };

export function UsageBudgets({ project, phases, tasks, canManage }: UsageBudgetsProps) {
  const query = useWidgetQuery(async () => {
    const [{ usage }, { budgets }] = await Promise.all([api.agentUsage(project.id), api.agentBudgets(project.id)]);
    return { usage, budgets };
  });
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState("");
  const budgets = query.data?.budgets ?? [];

  function scopeName(scope: AgentBudgetScope, scopeId: string) {
    if (scope === "PROJECT") return "Whole project";
    if (scope === "PHASE") {
      const phase = phases.find((item) => item.id === scopeId);
      return phase ? `Phase ${phase.number}: ${phase.goal}` : "Deleted phase";
    }
    const task = tasks.find((item) => item.id === scopeId);
    return task ? `${project.key}-${task.number}: ${task.title}` : "Deleted task";
  }

  /** Places without a budget yet; saving over an existing one has to go through Edit. */
  function openTargets(scope: AgentBudgetScope) {
    const ids = scope === "PROJECT" ? [project.id] : (scope === "PHASE" ? phases : tasks).map((item) => item.id);
    return ids.filter((id) => !budgets.some((budget) => budget.scope === scope && budget.scopeId === id));
  }
  const openScopes = (Object.keys(SCOPES) as AgentBudgetScope[]).filter((scope) => openTargets(scope).length > 0);

  function start(budget?: AgentBudget) {
    setError("");
    setSaved("");
    if (budget) setDraft({ editing: true, scope: budget.scope, scopeId: budget.scopeId, action: budget.action, limits: budgetForm(budget.limits) });
    else if (openScopes[0]) setDraft({ editing: false, scope: openScopes[0], scopeId: openTargets(openScopes[0])[0]!, action: "WARN", limits: budgetForm() });
  }

  async function run(work: () => Promise<unknown>, done: string) {
    setBusy(true);
    setError("");
    setSaved("");
    try {
      await work();
      setDraft(null);
      setSaved(done);
      query.reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not update the budget");
    } finally { setBusy(false); }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (!draft) return;
    const limits = budgetInput(draft.limits);
    if (!limits) { setError("Set at least one limit above zero."); return; }
    void run(() => api.saveAgentBudget(project.id, draft.scope, draft.scopeId, { action: draft.action, limits }), "Budget saved");
  }

  function remove(budget: AgentBudget) {
    const name = scopeName(budget.scope, budget.scopeId);
    if (!window.confirm(`Remove the budget for "${name}"? Its limits stop applying immediately.`)) return;
    void run(() => api.deleteAgentBudget(project.id, budget.scope, budget.scopeId), "Budget removed");
  }

  return (
    <section className={styles.root} aria-labelledby="usage-budgets-title">
      <header className={styles.heading}>
        <div>
          <h3 id="usage-budgets-title">Agent usage and budgets</h3>
          <p>All recorded agent work in this project. Tokens include cached input.</p>
        </div>
        {canManage && query.data && !draft && openScopes.length > 0 && (
          <button type="button" className="button button-secondary" onClick={() => start()}><Plus /> Add budget</button>
        )}
      </header>

      {error && <div className="form-error" role="alert">{error}</div>}
      {saved && <p className={styles.saved} role="status">{saved}</p>}

      {draft && (
        <form className={styles.form} onSubmit={save} aria-label={draft.editing ? "Edit budget" : "Add budget"}>
          {draft.editing ? <strong className={styles.wide}>{scopeName(draft.scope, draft.scopeId)}</strong> : (
            <>
              <label>Applies to
                <select value={draft.scope} onChange={(event) => { const scope = event.target.value as AgentBudgetScope; setDraft({ ...draft, scope, scopeId: openTargets(scope)[0]! }); }}>
                  {openScopes.map((scope) => <option key={scope} value={scope}>{SCOPES[scope]}</option>)}
                </select>
              </label>
              {draft.scope !== "PROJECT" && (
                <label>{draft.scope === "PHASE" ? "Phase" : "Task"}
                  <select value={draft.scopeId} onChange={(event) => setDraft({ ...draft, scopeId: event.target.value })}>
                    {openTargets(draft.scope).map((id) => <option key={id} value={id}>{scopeName(draft.scope, id)}</option>)}
                  </select>
                </label>
              )}
            </>
          )}
          <label className={styles.wide}>When a limit is reached
            <select value={draft.action} onChange={(event) => setDraft({ ...draft, action: event.target.value as AgentBudgetAction })}>
              {(Object.keys(BUDGET_ACTIONS) as AgentBudgetAction[]).map((action) => <option key={action} value={action}>{BUDGET_ACTIONS[action].label}</option>)}
            </select>
            <small>{BUDGET_ACTIONS[draft.action].description}</small>
          </label>
          <fieldset className={styles.wide}>
            <legend>Limits (leave blank for no limit)</legend>
            {BUDGET_LIMITS.map(({ key, field, step }) => (
              <label key={key}>{field}
                <input type="number" inputMode="decimal" min={step === "any" ? 0 : 1} step={step} value={draft.limits[key]} onChange={(event) => setDraft({ ...draft, limits: { ...draft.limits, [key]: event.target.value } })} />
              </label>
            ))}
          </fieldset>
          <footer className={styles.wide}>
            <button type="button" className="button button-secondary" disabled={busy} onClick={() => { setDraft(null); setError(""); }}>Cancel</button>
            <button type="submit" className="button button-primary" disabled={busy}>{busy ? "Saving…" : "Save budget"}</button>
          </footer>
        </form>
      )}

      {query.error ? <WidgetError message="Could not load agent usage." onRetry={query.reload} /> : !query.data ? <p role="status">Loading agent usage…</p> : (
        <>
          {query.data.usage.total.eventCount === 0 ? <p className={styles.empty}>No agent runs recorded yet.</p> : (
            <dl className={styles.figures}>
              {usageFigures(query.data.usage.total).map((figure) => (
                <div key={figure.label}><dt>{figure.label}</dt><dd><strong>{figure.value}</strong><small>{figure.note}</small></dd></div>
              ))}
            </dl>
          )}
          {budgets.length === 0 ? <p className={styles.empty}>No budgets set. Agents can work without a usage limit.</p> : (
            <ul className={styles.budgets} aria-label="Budgets">
              {budgets.map((budget) => {
                const name = scopeName(budget.scope, budget.scopeId);
                const rows = budgetProgress(budget, budgetTotals(query.data!.usage, budget));
                return (
                  <li key={budget.id}>
                    <header>
                      <div>
                        <strong>{name}</strong>
                        <small>{BUDGET_ACTIONS[budget.action].description}</small>
                      </div>
                      <span className={rows.some((row) => row.reached) ? styles.reached : styles.action}>{BUDGET_ACTIONS[budget.action].label}{rows.some((row) => row.reached) ? " · Limit reached" : ""}</span>
                      {canManage && (
                        <span className={styles.buttons}>
                          <button type="button" className="icon-button" disabled={busy} aria-label={`Edit budget for ${name}`} onClick={() => start(budget)}><Pencil /></button>
                          <button type="button" className="icon-button" disabled={busy} aria-label={`Remove budget for ${name}`} onClick={() => remove(budget)}><Trash2 /></button>
                        </span>
                      )}
                    </header>
                    {rows.map((row) => (
                      <div className={styles.limit} key={row.key}>
                        <span>{row.label}</span><span>{row.used} of {row.limit}</span>
                        <progress className={row.reached ? styles.full : undefined} max={100} value={row.percent} aria-label={`${row.label} used for ${name}`} />
                        {row.missing > 0 && <small>{row.missing === 1 ? "1 attempt did not report this, so it is" : `${row.missing} attempts did not report this, so they are`} not counted.</small>}
                      </div>
                    ))}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
