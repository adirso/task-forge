import { Workflow } from "lucide-react";
import styles from "./ManagementNotice.module.css";

export function ManagementNotice() {
  return <div className={styles.root} role="note"><Workflow aria-hidden="true" /><span>One Above All is managing this task. Changing its status or assignee can interrupt the work.</span></div>;
}
