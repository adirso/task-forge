import { CalendarDays, CircleAlert, CornerDownRight, GitBranch, GitPullRequest } from "lucide-react";
import { formatDate, priorityMeta, statusMeta } from "../../../../lib/ui";
import { Avatar } from "../../../../components/Avatar";
import { TaskTagPills } from "../../../../components/TaskTags";
import { TaskDependencyPills } from "../../../../components/TaskDependencies";
import { TaskTypePill } from "../../../../components/TaskTypePill";
import type { TaskListCardProps } from "./types";
import styles from "./TaskListCard.module.css";

export function TaskListCard({ task, project, onOpen }: TaskListCardProps) {
  const taskKey = `${project.key}-${task.number}`;
  return (
    <li className={`${styles.root}${task.parentId ? ` ${styles.subtask}` : ""}`}>
      <div className={styles.row}>
        <span className="task-key">{taskKey}</span>
        {task.parentId && <span className={styles.subtaskLabel}><CornerDownRight aria-hidden="true" /> Subtask</span>}
        {task.branch && <GitBranch className={styles.branch} role="img" aria-label={`Branch ${task.branch}`} />}
        <span className={`priority priority-${task.priority.toLowerCase()} ${styles.end}`}>
          {priorityMeta[task.priority].symbol} {priorityMeta[task.priority].label}
        </span>
      </div>
      {/* The button covers the whole card, while the pull request link stays a separate control above it. */}
      <button type="button" className={styles.title} aria-label={`${taskKey}: ${task.title}`} onClick={() => onOpen(task)}>{task.title}</button>
      <div className={styles.row}>
        <span className={`status-pill tone-${statusMeta[task.status].tone}`}><i />{statusMeta[task.status].label}</span>
        <TaskTypePill type={task.type} />
        <TaskTagPills tags={task.tags} limit={3} />
      </div>
      {task.dependencies.length > 0 && <div className={styles.dependencies}><TaskDependencyPills dependencies={task.dependencies} limit={4} /></div>}
      {task.blockedReason && <p className={styles.blocked}><CircleAlert aria-hidden="true" /> {task.blockedReason}</p>}
      <div className={`${styles.row} ${styles.meta}`}>
        <span className={styles.assignee}>
          {task.assignee ? <><Avatar user={task.assignee} size="sm" /> <span>{task.assignee.name}</span></> : "Unassigned"}
        </span>
        <span>{task.estimatePoints === null ? "No estimate" : `${task.estimatePoints} ${task.estimatePoints === 1 ? "pt" : "pts"}`}</span>
        {task.dueDate && <span className={styles.date}><CalendarDays role="img" aria-label="Due" /> {formatDate(task.dueDate)}</span>}
        {task.pullRequestUrl && (
          <a
            className={`${styles.pr} ${styles.end} pr-${task.pullRequestState?.toLowerCase() ?? "closed"}`}
            href={task.pullRequestUrl}
            target="_blank"
            rel="noreferrer"
            onClick={(event) => event.stopPropagation()}
            title={task.pullRequestTitle ?? task.pullRequestUrl}
          >
            <GitPullRequest aria-hidden="true" /> PR {task.pullRequestState?.toLowerCase()}
          </a>
        )}
      </div>
    </li>
  );
}
