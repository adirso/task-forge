import { ChevronLeft, ChevronRight, Download, X } from "lucide-react";
import type { Attachment } from "@taskforge/contracts";
import { attachmentPreviewKind } from "../../../../lib/attachmentPreview";
import styles from "./Attachments.module.css";

export type AttachmentPreviewContent =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; url?: string; text?: string; truncated?: boolean };

export type AttachmentPreviewDialogProps = {
  attachment: Attachment;
  index: number;
  total: number;
  content: AttachmentPreviewContent;
  onClose: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onDownload: (attachment: Attachment) => void;
};

export function AttachmentPreviewDialog({ attachment, index, total, content, onClose, onPrevious, onNext, onDownload }: AttachmentPreviewDialogProps) {
  const kind = attachmentPreviewKind(attachment.mimeType);
  return (
    <div className={styles.backdrop} onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className={styles.dialog} role="dialog" aria-modal="true" aria-label={`Preview of ${attachment.fileName}`}>
        <header className={styles.dialogHeader}>
          <strong title={attachment.fileName}>{attachment.fileName}</strong>
          {total > 1 && <small>{index + 1} of {total}</small>}
          <button type="button" title="Download attachment" onClick={() => onDownload(attachment)}><Download /></button>
          <button type="button" title="Close preview" autoFocus onClick={onClose}><X /></button>
        </header>
        <div className={styles.stage}>
          {total > 1 && <button type="button" className={`${styles.nav} ${styles.previous}`} title="Previous attachment" onClick={onPrevious}><ChevronLeft /></button>}
          {content.status === "loading" ? <p className={styles.placeholder}>Loading preview…</p>
            : content.status === "error" ? <p className={styles.placeholder} role="alert">Could not load this preview. You can still download the file.</p>
            : kind === "image" && content.url ? <img className={styles.image} src={content.url} alt={attachment.fileName} />
            : kind === "pdf" && content.url ? <iframe className={styles.document} src={content.url} title={attachment.fileName} />
            : kind === "text" ? (
              <div className={styles.text}>
                <pre>{content.text ?? ""}</pre>
                {content.truncated && <p className={styles.placeholder}>Preview truncated. Download the file to see all of it.</p>}
              </div>
            )
            : <p className={styles.placeholder}>This file type can only be downloaded.</p>}
          {total > 1 && <button type="button" className={`${styles.nav} ${styles.next}`} title="Next attachment" onClick={onNext}><ChevronRight /></button>}
        </div>
      </div>
    </div>
  );
}
