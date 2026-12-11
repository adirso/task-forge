import { useEffect, useState } from "react";
import type { AgentArtifact } from "@taskforge/contracts";
import { Image } from "lucide-react";
import { isRecording, visualProof } from "../../../../lib/agentArtifacts";
import { api } from "../../../../lib/api";
import styles from "./VisualProof.module.css";

function Capture({ artifact }: { artifact: AgentArtifact }) {
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  // Artifact downloads need the session token, which <img> and <video> cannot send themselves.
  useEffect(() => {
    let active = true;
    let objectUrl: string | null = null;
    setUrl(null);
    setFailed(false);
    api.downloadAgentArtifact(artifact.id).then((blob) => {
      if (!active) return;
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    }).catch(() => { if (active) setFailed(true); });
    return () => { active = false; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [artifact.id]);

  const media = failed ? <p className={styles.placeholder} role="alert">Could not load this capture.</p>
    : !url ? <p className={styles.placeholder}>Loading…</p>
    : isRecording(artifact) ? <video className={styles.media} src={url} controls playsInline preload="metadata" aria-label={artifact.name} onError={() => setFailed(true)} />
    : <a href={url} target="_blank" rel="noreferrer" aria-label={`Open ${artifact.name} full size`}><img className={styles.media} src={url} alt={artifact.name} onError={() => setFailed(true)} /></a>;

  return <figure className={styles.capture}>{media}<figcaption>{artifact.name}</figcaption></figure>;
}

export function VisualProof({ artifacts }: { artifacts: AgentArtifact[] }) {
  const proof = visualProof(artifacts);
  if (!proof) return null;
  const groups = [{ label: "Before", items: proof.before }, { label: "After", items: proof.after }].filter((group) => group.items.length);

  return (
    <section className={styles.root} aria-label="Visual proof">
      <div className="section-heading">
        <span><Image /> Visual proof</span>
        <small>Commit {proof.headSha.slice(0, 12)}</small>
      </div>
      <div className={styles.groups}>
        {groups.map((group) => (
          <div className={styles.group} role="group" aria-label={group.label} key={group.label}>
            <h4>{group.label}</h4>
            {group.items.map((artifact) => <Capture artifact={artifact} key={artifact.id} />)}
          </div>
        ))}
      </div>
    </section>
  );
}
