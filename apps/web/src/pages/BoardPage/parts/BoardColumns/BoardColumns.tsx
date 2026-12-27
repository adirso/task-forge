import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import type { TaskStatus } from "@taskforge/contracts";
import { Plus } from "lucide-react";
import { statusMeta } from "../../../../lib/ui";
import { TaskCard } from "../../../../components/TaskCard";
import type { BoardColumnsProps } from "./types";
import styles from "./BoardColumns.module.css";

export function BoardColumns({ tasks, project, onOpen, onCreate, onMove }: BoardColumnsProps) {
  // Phones show one status at a time once a pill is tapped; the stylesheet ignores this on wider screens.
  const [selected, setSelected] = useState<TaskStatus | null>(null);
  const stripRef = useRef<HTMLDivElement>(null);
  const boardRef = useRef<HTMLDivElement>(null);
  const hidden = project.hiddenEmptyStatuses ?? project.availableStatuses;
  const columns = project.availableStatuses
    .map((status) => {
      const statusTasks = tasks.filter((task) => task.status === status);
      return { status, statusTasks, hiddenEmpty: statusTasks.length === 0 && hidden.includes(status) };
    })
    // The selected status stays open on phones after its last task moves away.
    .filter((column) => !column.hiddenEmpty || column.status === selected);
  const focused = columns.find((column) => column.status === selected)?.status ?? null;

  useLayoutEffect(() => {
    const strip = stripRef.current;
    const board = boardRef.current;
    if (!strip?.offsetParent || !board) return;
    // Show the chosen column from its top when the page was already scrolled past it.
    if (board.getBoundingClientRect().top < strip.getBoundingClientRect().bottom) board.scrollIntoView({ block: "start" });
  }, [focused]);

  function pill(status: TaskStatus | null, count: number) {
    return (
      <button
        key={status ?? "all"}
        type="button"
        aria-pressed={focused === status}
        onClick={(event) => {
          event.currentTarget.scrollIntoView({ block: "nearest", inline: "center" });
          setSelected(status);
        }}
      >
        {status && <span className={`status-dot ${statusMeta[status].tone}`} />}
        {status ? statusMeta[status].label : "All"} <b>{count}</b>
      </button>
    );
  }

  return (
    <>
      {columns.length > 0 && (
        <div className={styles.strip} ref={stripRef} role="group" aria-label="Show status">
          {pill(null, tasks.length)}
          {columns.map(({ status, statusTasks }) => pill(status, statusTasks.length))}
        </div>
      )}
      <div
        className={`${styles.board}${focused ? ` ${styles.filtered}` : ""}`}
        ref={boardRef}
        style={{ "--status-count": columns.filter((column) => !column.hiddenEmpty).length } as CSSProperties}
      >
        {columns.map(({ status, statusTasks, hiddenEmpty }) => (
          <section
            className={`${styles.column}${status === focused ? ` ${styles.focused}` : ""}${hiddenEmpty ? ` ${styles.hiddenEmpty}` : ""}`}
            key={status}
            aria-label={`${statusMeta[status].label} tasks`}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              const id = e.dataTransfer.getData("text/task-id");
              if (id) onMove(id, status);
            }}
          >
            <header>
              <span className={`status-dot ${statusMeta[status].tone}`} />
              <strong>{statusMeta[status].label}</strong>
              <span>{statusTasks.length}</span>
              <button type="button" aria-label={`Create task in ${statusMeta[status].label}`} onClick={() => onCreate(status)}><Plus /></button>
            </header>
            <div className={styles.body}>
              {statusTasks.map((task) => (
                <TaskCard key={task.id} task={task} project={project} onOpen={() => onOpen(task)} onMove={(next) => onMove(task.id, next)} />
              ))}
              <button type="button" className={styles.addQuiet} onClick={() => onCreate(status)}>
                <Plus /> Add task
              </button>
            </div>
          </section>
        ))}
      </div>
    </>
  );
}
