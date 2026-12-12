import type { Attachment } from "@taskforge/contracts";

export type AttachmentPreviewKind = "image" | "pdf" | "text";

/** Characters of a text attachment shown in the preview; the rest stays a download. */
export const TEXT_PREVIEW_LIMIT = 200_000;

/**
 * What the task modal can show in-app. Images (SVG included) are only ever rendered through <img>,
 * which never runs scripts; anything else (Office documents) stays download-only.
 */
export function attachmentPreviewKind(mimeType: string): AttachmentPreviewKind | null {
  const type = mimeType.split(";")[0]!.trim().toLowerCase();
  if (type.startsWith("image/")) return "image";
  if (type === "application/pdf") return "pdf";
  if (type === "text/plain") return "text";
  return null;
}

export const previewableAttachments = (attachments: Attachment[]) => attachments.filter((attachment) => attachmentPreviewKind(attachment.mimeType));

export function truncatePreviewText(text: string) {
  return text.length > TEXT_PREVIEW_LIMIT ? { text: text.slice(0, TEXT_PREVIEW_LIMIT), truncated: true } : { text, truncated: false };
}

type ObjectUrlCacheOptions = {
  load: (id: string) => Promise<Blob>;
  create: (blob: Blob) => string;
  revoke: (url: string) => void;
};

/**
 * Object URLs for attachment previews, created once per attachment and revoked when the
 * attachment is removed (retain) or the modal closes (dispose). A download that finishes after
 * its attachment is gone is revoked straight away instead of leaking.
 */
export function createObjectUrlCache({ load, create, revoke }: ObjectUrlCacheOptions) {
  const urls = new Map<string, string>();
  const pending = new Map<string, Promise<string>>();
  let generation = 0;

  return {
    get: (id: string) => urls.get(id),
    load(id: string) {
      const ready = urls.get(id);
      if (ready) return Promise.resolve(ready);
      const inFlight = pending.get(id);
      if (inFlight) return inFlight;
      const started = generation;
      const request = load(id).then((blob) => {
        const url = create(blob);
        if (started !== generation || pending.get(id) !== request) { revoke(url); throw new Error("Attachment preview is no longer needed"); }
        pending.delete(id);
        urls.set(id, url);
        return url;
      }, (error: unknown) => { if (pending.get(id) === request) pending.delete(id); throw error; });
      pending.set(id, request);
      return request;
    },
    retain(ids: Iterable<string>) {
      const keep = new Set(ids);
      for (const [id, url] of urls) if (!keep.has(id)) { revoke(url); urls.delete(id); }
      for (const id of [...pending.keys()]) if (!keep.has(id)) pending.delete(id);
    },
    dispose() {
      generation += 1;
      for (const url of urls.values()) revoke(url);
      urls.clear();
      pending.clear();
    },
  };
}

export type ObjectUrlCache = ReturnType<typeof createObjectUrlCache>;
