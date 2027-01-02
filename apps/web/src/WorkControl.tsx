import { useEffect, useRef, useState } from "react";
import { api, type WorkPause } from "./lib/api";
import styles from "./WorkControl.module.css";

type Props = {
  project: { id: string; name: string; ownerId: string } | null;
  user: { id: string; role: string; kind: string };
};

export function WorkControl({ project, user }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const target = project?.id ?? "workspace";
  const [scope, setScope] = useState(target);
  const [pauses, setPauses] = useState<WorkPause[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const admin = user.role === "ADMIN";
  const allowed = user.kind === "HUMAN" && (admin || project?.ownerId === user.id);
  const label = (id: string) => id === "workspace" ? "Entire workspace" : project?.name;
  const [resume, setResume] = useState(false);

  useEffect(() => {
    let active = true;
    const refresh = () => api.workState(target).then(data => {
      if (active) { setPauses(data); setUnavailable(false); }
    }).catch(() => { if (active) setUnavailable(true); });
    void refresh();
    const timer = window.setInterval(refresh, 15000);
    return () => { active = false; window.clearInterval(timer); };
  }, [target, busy]);

  function open(id: string, lifting: boolean) {
    setScope(id);
    setResume(lifting);
    setError("");
    dialog.current?.querySelector("form")?.reset();
    dialog.current?.showModal();
  }

  if (!allowed && !pauses.length && !unavailable) return null;
  return <header className={styles.bar}>
    {unavailable && <span role="alert">Couldn’t refresh agent work status</span>}
    {pauses.map(p => <div role="status" key={p.scope} className={styles.banner}>
      <span><strong>{label(p.scope)} · Agent work paused</strong> by {p.actor} on {new Date(p.at).toLocaleString()} · {p.reason}</span>
      {allowed && (admin || p.scope === project?.id) && <button onClick={() => open(p.scope, true)}>Resume</button>}
    </div>)}
    {allowed && <button onClick={() => open(target, false)}>Pause all agent work</button>}
    <dialog ref={dialog} className={styles.dialog} aria-labelledby="work-title">
      <form onSubmit={async event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        setBusy(true);
        try {
          await api.controlWork(scope, { paused: !resume, stopNow: !resume && data.has("stop"), reason: String(data.get("reason")) });
          dialog.current?.close();
        } catch { setError("Couldn’t change agent work. Check your access and try again."); }
        finally { setBusy(false); }
      }}>
        <h2 id="work-title">{resume ? "Resume agent work" : "Pause all agent work"}</h2>
        {admin && project && !resume ? <label>Scope
          <select value={scope} onChange={e => setScope(e.target.value)}>
            <option value={project.id}>{project.name}</option>
            <option value="workspace">Entire workspace</option>
          </select>
        </label> : <strong>{label(scope)}</strong>}
        {resume ? <p>Queued work can continue. Other pauses stay in effect. Resume stopped runs individually.</p> : <>
          <p>New runs, retries, repairs and merges will wait. Active runs can finish unless you stop them now.</p>
          <label><input type="checkbox" name="stop" /> Stop now and revoke run credentials. Work is kept.</label>
        </>}
        <label>Reason visible to members<input type="text" name="reason" maxLength={500} required pattern=".*\S.*" /></label>
        {error && <span role="alert">{error}</span>}
        <footer><button type="button" onClick={() => dialog.current?.close()}>Cancel</button>
          <button disabled={busy}>{resume ? "Resume" : "Confirm pause"}</button></footer>
      </form>
    </dialog>
  </header>;
}
