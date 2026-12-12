import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Attachment } from "@taskforge/contracts";
import { api } from "../../../../lib/api";
import { attachmentPreviewKind, createObjectUrlCache, previewableAttachments, truncatePreviewText } from "../../../../lib/attachmentPreview";
import { AttachmentList } from "./AttachmentList";
import { AttachmentPreviewDialog, type AttachmentPreviewContent } from "./AttachmentPreviewDialog";

type AttachmentGalleryProps = {
  attachments: Attachment[];
  onDownload: (attachment: Attachment) => void;
  onRemove: (attachment: Attachment) => void;
};

/**
 * Attachment downloads need the session token, which <img> and <iframe> cannot send, so previews are
 * fetched through the authenticated download route and shown from object URLs that this component owns.
 */
export function AttachmentGallery({ attachments, onDownload, onRemove }: AttachmentGalleryProps) {
  const byId = useRef(new Map<string, Attachment>());
  byId.current = new Map(attachments.map((attachment) => [attachment.id, attachment]));
  const cache = useMemo(() => createObjectUrlCache({
    // Re-type the blob from the stored MIME type so the browser renders it as that type and nothing else.
    load: async (id) => new Blob([await api.downloadTaskAttachment(id)], { type: byId.current.get(id)?.mimeType ?? "application/octet-stream" }),
    create: (blob) => URL.createObjectURL(blob),
    revoke: (url) => URL.revokeObjectURL(url),
  }), []);
  const [thumbnails, setThumbnails] = useState<Record<string, string | undefined>>({});
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [content, setContent] = useState<AttachmentPreviewContent>({ status: "loading" });

  // Closing the modal unmounts the gallery: revoke every object URL it created.
  useEffect(() => () => cache.dispose(), [cache]);

  // A removed attachment loses its object URL and, if open, its preview.
  const ids = attachments.map((attachment) => attachment.id).join("\n");
  useEffect(() => {
    const kept = new Set(ids ? ids.split("\n") : []);
    cache.retain(kept);
    setThumbnails((current) => Object.fromEntries(Object.entries(current).filter(([id]) => kept.has(id))));
    setPreviewId((current) => (current && kept.has(current) ? current : null));
  }, [cache, ids]);

  const loadThumbnail = useCallback((attachment: Attachment) => {
    cache.load(attachment.id).then((url) => setThumbnails((current) => ({ ...current, [attachment.id]: url }))).catch(() => undefined);
  }, [cache]);

  const previewable = previewableAttachments(attachments);
  const index = previewable.findIndex((attachment) => attachment.id === previewId);
  const current = index >= 0 ? previewable[index]! : null;

  useEffect(() => {
    if (!current) return;
    let active = true;
    setContent({ status: "loading" });
    const kind = attachmentPreviewKind(current.mimeType);
    const loaded: Promise<AttachmentPreviewContent> = kind === "text"
      ? api.downloadTaskAttachment(current.id).then(async (blob) => ({ status: "ready", ...truncatePreviewText(await blob.text()) }))
      : cache.load(current.id).then((url) => {
        if (kind === "image") setThumbnails((items) => ({ ...items, [current.id]: url }));
        return { status: "ready", url };
      });
    loaded.then((next) => { if (active) setContent(next); }, () => { if (active) setContent({ status: "error" }); });
    return () => { active = false; };
  }, [cache, current]);

  const step = useCallback((offset: number) => {
    if (!previewable.length || index < 0) return;
    setPreviewId(previewable[(index + offset + previewable.length) % previewable.length]!.id);
  }, [index, previewable]);

  useEffect(() => {
    if (!current) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPreviewId(null);
      else if (event.key === "ArrowLeft") step(-1);
      else if (event.key === "ArrowRight") step(1);
      else return;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [current, step]);

  return (
    <>
      <AttachmentList
        attachments={attachments}
        thumbnails={thumbnails}
        onNeedThumbnail={loadThumbnail}
        onPreview={(attachment) => setPreviewId(attachment.id)}
        onDownload={onDownload}
        onRemove={onRemove}
      />
      {current && createPortal(
        <AttachmentPreviewDialog
          attachment={current}
          index={index}
          total={previewable.length}
          content={content}
          onClose={() => setPreviewId(null)}
          onPrevious={() => step(-1)}
          onNext={() => step(1)}
          onDownload={onDownload}
        />,
        document.body,
      )}
    </>
  );
}
