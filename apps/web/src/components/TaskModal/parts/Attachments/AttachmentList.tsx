import { useEffect, useRef } from "react";
import { Download, Eye, FileText, Image, X } from "lucide-react";
import type { Attachment } from "@taskforge/contracts";
import { attachmentPreviewKind } from "../../../../lib/attachmentPreview";
import styles from "./Attachments.module.css";

export type AttachmentListProps = {
  attachments: Attachment[];
  /** Object URLs of image thumbnails loaded so far, keyed by attachment id. */
  thumbnails: Record<string, string | undefined>;
  onNeedThumbnail: (attachment: Attachment) => void;
  onPreview: (attachment: Attachment) => void;
  onDownload: (attachment: Attachment) => void;
  onRemove: (attachment: Attachment) => void;
};

export function AttachmentList({ attachments, thumbnails, onNeedThumbnail, onPreview, onDownload, onRemove }: AttachmentListProps) {
  return (
    <div className={styles.list}>
      {attachments.map((attachment) => {
        const kind = attachmentPreviewKind(attachment.mimeType);
        return (
          <article className={styles.item} key={attachment.id}>
            {kind === "image" ? (
              <LazyThumbnail attachment={attachment} url={thumbnails[attachment.id]} onVisible={onNeedThumbnail} onOpen={onPreview} />
            ) : kind ? (
              <button type="button" className={styles.icon} aria-label={`Preview ${attachment.fileName}`} onClick={() => onPreview(attachment)}><FileText /></button>
            ) : (
              <span className={styles.icon}><FileText /></span>
            )}
            <span className={styles.meta}>
              <strong title={attachment.fileName}>{attachment.fileName}</strong>
              <small>{formatBytes(attachment.size)} · {attachment.uploadedBy.name}</small>
            </span>
            {kind ? <button type="button" title="Preview attachment" onClick={() => onPreview(attachment)}><Eye /></button> : <span aria-hidden="true" />}
            <button type="button" title="Download attachment" onClick={() => onDownload(attachment)}><Download /></button>
            <button type="button" className={styles.remove} title="Remove attachment" onClick={() => onRemove(attachment)}><X /></button>
          </article>
        );
      })}
    </div>
  );
}

/** Asks for its image only once it scrolls near view, so many large photos never block the modal. */
function LazyThumbnail({ attachment, url, onVisible, onOpen }: { attachment: Attachment; url: string | undefined; onVisible: (attachment: Attachment) => void; onOpen: (attachment: Attachment) => void }) {
  const ref = useRef<HTMLButtonElement>(null);
  const requested = Boolean(url);
  useEffect(() => {
    if (requested) return;
    const element = ref.current;
    if (!element || typeof IntersectionObserver === "undefined") { onVisible(attachment); return; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { observer.disconnect(); onVisible(attachment); }
    }, { rootMargin: "120px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [attachment, onVisible, requested]);

  return (
    <button type="button" ref={ref} className={`${styles.icon} ${styles.thumbnail}`} aria-label={`Preview ${attachment.fileName}`} onClick={() => onOpen(attachment)}>
      {url ? <img src={url} alt={attachment.fileName} loading="lazy" decoding="async" /> : <Image />}
    </button>
  );
}

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
