import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Attachment } from "@taskforge/contracts";
import { attachmentPreviewKind, createObjectUrlCache, previewableAttachments, TEXT_PREVIEW_LIMIT, truncatePreviewText } from "../src/lib/attachmentPreview.js";
import { AttachmentList } from "../src/components/TaskModal/parts/Attachments/AttachmentList.js";
import { AttachmentPreviewDialog } from "../src/components/TaskModal/parts/Attachments/AttachmentPreviewDialog.js";

const attachment = (id: string, fileName: string, mimeType: string) => ({ id, taskId: "task-1", fileName, mimeType, size: 2048, createdAt: "2026-01-01T00:00:00.000Z", uploadedBy: { id: "u-1", name: "Ada" }, downloadUrl: `/api/attachments/${id}/download` }) as Attachment;
const photo = attachment("a-photo", "screenshot.png", "image/png");
const sheet = attachment("a-sheet", "budget.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
const noop = () => undefined;
const listProps = { thumbnails: {}, onNeedThumbnail: noop, onPreview: noop, onDownload: noop, onRemove: noop };
const dialogProps = { index: 0, total: 1, onClose: noop, onPrevious: noop, onNext: noop, onDownload: noop };

test("images, PDFs and plain text are previewable; Office files are download-only", () => {
  assert.equal(attachmentPreviewKind("image/png"), "image");
  assert.equal(attachmentPreviewKind("image/svg+xml"), "image");
  assert.equal(attachmentPreviewKind("application/pdf"), "pdf");
  assert.equal(attachmentPreviewKind("text/plain; charset=utf-8"), "text");
  assert.equal(attachmentPreviewKind(sheet.mimeType), null);
  assert.equal(attachmentPreviewKind("text/html"), null);
  assert.deepEqual(previewableAttachments([photo, sheet]).map((item) => item.id), ["a-photo"]);
});

test("an image attachment renders as a thumbnail that opens a preview", () => {
  const html = renderToStaticMarkup(createElement(AttachmentList, { ...listProps, attachments: [photo], thumbnails: { "a-photo": "blob:thumb" } }));
  assert.match(html, /<img src="blob:thumb" alt="screenshot.png" loading="lazy"/);
  assert.match(html, /aria-label="Preview screenshot.png"/);
  assert.match(html, /title="Preview attachment"/);
  assert.match(html, /title="Download attachment"/);
});

test("an image thumbnail waits for its object URL before rendering an <img>", () => {
  const html = renderToStaticMarkup(createElement(AttachmentList, { ...listProps, attachments: [photo] }));
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /aria-label="Preview screenshot.png"/);
});

test("the image preview dialog shows the full image in-app with download and close", () => {
  const html = renderToStaticMarkup(createElement(AttachmentPreviewDialog, { ...dialogProps, attachment: photo, total: 2, content: { status: "ready", url: "blob:full" } }));
  assert.match(html, /role="dialog"/);
  assert.match(html, /<img class="image" src="blob:full" alt="screenshot.png"/);
  assert.match(html, /1 of 2/);
  assert.match(html, /title="Next attachment"/);
  assert.match(html, /title="Download attachment"/);
  assert.match(html, /title="Close preview"/);
});

test("PDF and text previews render in an iframe and a <pre>", () => {
  const pdf = renderToStaticMarkup(createElement(AttachmentPreviewDialog, { ...dialogProps, attachment: attachment("a-pdf", "spec.pdf", "application/pdf"), content: { status: "ready", url: "blob:pdf" } }));
  assert.match(pdf, /<iframe class="document" src="blob:pdf" title="spec.pdf"/);
  const text = renderToStaticMarkup(createElement(AttachmentPreviewDialog, { ...dialogProps, attachment: attachment("a-txt", "notes.txt", "text/plain"), content: { status: "ready", text: "<b>not html</b>", truncated: true } }));
  assert.match(text, /<pre>&lt;b&gt;not html&lt;\/b&gt;<\/pre>/);
  assert.match(text, /Preview truncated/);
});

test("an unsupported attachment type offers download only", () => {
  const html = renderToStaticMarkup(createElement(AttachmentList, { ...listProps, attachments: [sheet] }));
  assert.match(html, /title="Download attachment"/);
  assert.match(html, /title="Remove attachment"/);
  assert.doesNotMatch(html, /Preview/);
  assert.doesNotMatch(html, /<img/);
});

test("long text previews are truncated", () => {
  assert.deepEqual(truncatePreviewText("short"), { text: "short", truncated: false });
  const long = truncatePreviewText("x".repeat(TEXT_PREVIEW_LIMIT + 5));
  assert.equal(long.text.length, TEXT_PREVIEW_LIMIT);
  assert.equal(long.truncated, true);
});

function fakeCache() {
  const created: string[] = [];
  const revoked: string[] = [];
  const pending = new Map<string, () => void>();
  let counter = 0;
  const cache = createObjectUrlCache({
    load: (id) => new Promise<Blob>((resolve) => pending.set(id, () => resolve(new Blob([id])))),
    create: () => { const url = `blob:${++counter}`; created.push(url); return url; },
    revoke: (url) => { revoked.push(url); },
  });
  const finish = async (id: string) => { pending.get(id)!(); await new Promise((resolve) => setImmediate(resolve)); };
  return { cache, created, revoked, finish };
}

test("object URLs are created once and revoked when an attachment is removed", async () => {
  const { cache, created, revoked, finish } = fakeCache();
  const first = cache.load("a");
  const again = cache.load("a");
  assert.equal(first, again);
  await finish("a");
  assert.equal(await first, "blob:1");
  assert.equal(await cache.load("a"), "blob:1");
  assert.deepEqual(created, ["blob:1"]);
  cache.retain(["b"]);
  assert.deepEqual(revoked, ["blob:1"]);
  assert.equal(cache.get("a"), undefined);
});

test("closing the modal revokes every object URL, including downloads still in flight", async () => {
  const { cache, revoked, finish } = fakeCache();
  const ready = cache.load("a");
  await finish("a");
  await ready;
  const late = cache.load("b").catch(() => "cancelled");
  cache.dispose();
  assert.deepEqual(revoked, ["blob:1"]);
  await finish("b");
  assert.equal(await late, "cancelled");
  assert.deepEqual(revoked, ["blob:1", "blob:2"]);
});

test("a download that finishes after its attachment was removed is revoked immediately", async () => {
  const { cache, revoked, finish } = fakeCache();
  const late = cache.load("a").catch(() => "cancelled");
  cache.retain([]);
  await finish("a");
  assert.equal(await late, "cancelled");
  assert.deepEqual(revoked, ["blob:1"]);
});
