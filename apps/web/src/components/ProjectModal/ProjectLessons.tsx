import { useState } from "react";
import { TASK_TYPES, type LessonDecision, type ProjectLesson } from "@taskforge/contracts";
import { api } from "../../lib/api";

export function ProjectLessons({ projectId }: { projectId: string }) {
  const [data, setData] = useState<Awaited<ReturnType<typeof api.lessons>>>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function load(change?: { id: string; decision: LessonDecision }) {
    setBusy(true);
    setError("");
    try {
      setData(await api.lessons(projectId, change));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to load lessons");
    } finally {
      setBusy(false);
    }
  }
  return <details onToggle={e => { if (e.currentTarget.open) void load(); }}>
    <summary style={{ cursor: "pointer" }}><strong>Project lessons</strong></summary>
    <small>Review untrusted suggestions before adding them to agent prompts. Decisions take effect immediately.</small>
    {busy && <p>Loading lessons…</p>}
    {error && <p role="alert">{error}</p>}
    {data?.lessons.length === 0 && <p>No repeated issues yet.</p>}
    {data?.lessons.map(item => <Lesson key={JSON.stringify(item)} item={item} editable={data.canManage}
      busy={busy} save={decision => load({ id: item.id, decision })} />)}
  </details>;
}

function Lesson({ item, editable, busy, save }: {
  item: ProjectLesson; editable: boolean; busy: boolean; save: (decision: LessonDecision) => void;
}) {
  const [text, setText] = useState(item.text);
  const [role, setRole] = useState(item.role);
  const [type, setType] = useState(item.taskType);
  const [path, setPath] = useState(item.path ?? "");
  const scope = { taskType: type, role, path: path.trim() || null };
  return <section style={{ marginTop: 12, display: "grid", gap: 8, overflowWrap: "anywhere" }}>
    <strong>{item.status} · {item.tasks} tasks · {item.uses} runs · {item.returns} tasks with a repeat</strong>
    {item.advice && <small>{item.advice}</small>}
    {editable && item.status !== "REJECTED" ? <>
      <label>Lesson<textarea maxLength={300} value={text} onChange={e => setText(e.target.value)} /></label>
      <div className="project-form-row">
        <label>Task type<select value={type ?? ""} onChange={e => setType(e.target.value as typeof type || null)}>
          <option value="">All types</option>{TASK_TYPES.map(t => <option key={t}>{t}</option>)}
        </select></label>
        <label>Run role<select value={role ?? ""} onChange={e => setRole(e.target.value as typeof role || null)}>
          <option value="">All roles</option>{["IMPLEMENTATION", "FIX", "REVIEW", "RE_REVIEW", "PLAN"].map(r => <option key={r}>{r}</option>)}
        </select></label>
      </div>
      <label>File or directory<input value={path} maxLength={160} placeholder="Any relevant file" onChange={e => setPath(e.target.value)} /></label>
      <div>
        <button type="button" disabled={busy || !text.trim()} onClick={() => save({ ...scope, text, status: "APPROVED" })}>
          {item.status === "APPROVED" ? "Save lesson" : "Approve lesson"}
        </button>{" "}
        <button type="button" disabled={busy} onClick={() => save({ text: item.text, path: item.path, role: item.role, taskType: item.taskType, status: "REJECTED" })}>
          {item.status === "APPROVED" ? "Retire lesson" : "Reject"}
        </button>
      </div>
    </> : <p>{item.text} · {item.taskType ?? "All types"} · {item.role ?? "All roles"} · {item.path ?? "All files"}</p>}
  </section>;
}
