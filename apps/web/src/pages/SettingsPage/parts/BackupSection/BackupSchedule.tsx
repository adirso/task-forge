import { useEffect, useState } from "react";
import type { BackupScheduleStatus } from "@taskforge/contracts";
import { CalendarClock } from "lucide-react";
import { api } from "../../../../lib/api";
import { formatBytes } from "../../../../components/TaskModal/parts/Attachments/AttachmentList";
import styles from "./BackupSection.module.css";

const REFRESH_MS = 30_000;
const time = (value: string) => new Date(value).toLocaleString();

export function BackupSchedule() {
  const [schedule, setSchedule] = useState<BackupScheduleStatus | null>(null);
  const [loadError, setLoadError] = useState("");

  useEffect(() => {
    let active = true;
    const load = () => api.backupSchedule()
      .then((result) => { if (active) { setSchedule(result.schedule); setLoadError(""); } })
      .catch(() => { if (active) setLoadError("Could not load the backup schedule"); });
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => { active = false; window.clearInterval(timer); };
  }, []);

  return (
    <section className={`${styles.card} ${styles.schedule}`} aria-labelledby="backup-schedule">
      <CalendarClock />
      <div>
        <h3 id="backup-schedule">Daily backup{schedule && <span className={schedule.enabled ? styles.on : styles.off}>{schedule.enabled ? "On" : "Off"}</span>}</h3>
        {loadError && <p role="alert">{loadError}</p>}
        {schedule && !schedule.enabled && <p>Set a backup folder on the server to turn it on. The deployment guide explains how.</p>}
        {schedule?.enabled && <p>Keeps the last {schedule.keep === 1 ? "copy" : `${schedule.keep} copies`} in <code>{schedule.folder}</code>, {schedule.includeSecrets ? "with" : "without"} passwords, tokens, and other secrets. Copies on the same disk as TaskForge are lost with that disk.</p>}
        {schedule && (schedule.enabled || schedule.lastSuccessAt) && (
          <dl className={styles.facts}>
            <dt>Last backup</dt>
            <dd>{schedule.lastSuccessAt ? <>{time(schedule.lastSuccessAt)}{schedule.lastFileSize !== null && ` · ${formatBytes(schedule.lastFileSize)}`}<small>{schedule.lastFileName}</small></> : "None yet"}</dd>
            {schedule.enabled && <><dt>{schedule.failing ? "Next try" : "Next backup"}</dt><dd>{schedule.running ? "Running now" : schedule.nextRunAt && Date.parse(schedule.nextRunAt) > Date.now() ? time(schedule.nextRunAt) : "Within a minute"}</dd></>}
            {schedule.lastError && schedule.lastFailedAt && !schedule.failing && <><dt>Last error</dt><dd>{schedule.lastError}<small>{time(schedule.lastFailedAt)}. Backups have worked since.</small></dd></>}
          </dl>
        )}
        {schedule?.failing && schedule.lastError && schedule.lastFailedAt && <p className={styles.failure} role="status"><strong>The last backup failed.</strong> {schedule.lastError}. {time(schedule.lastFailedAt)}</p>}
      </div>
    </section>
  );
}
