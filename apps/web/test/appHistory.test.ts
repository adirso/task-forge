import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import type { TaskStatus } from "@taskforge/contracts";
import { historyAction, readAppLocation } from "../src/lib/appHistory.js";

const at = (search: string, newTask: TaskStatus | null = null) => ({ href: `http://127.0.0.1:5173/${search}`, newTask });

test("readAppLocation recognises every deep link", () => {
  const nowhere = { project: null, task: null, view: null, phase: null };
  assert.deepEqual(readAppLocation(""), { ...nowhere, screen: "home" });
  assert.deepEqual(readAppLocation("?view=inbox"), { ...nowhere, screen: "inbox" });
  assert.deepEqual(readAppLocation("?settings=agents&agent=a1"), { ...nowhere, screen: "settings" });
  assert.deepEqual(readAppLocation("?task=TF-3"), { ...nowhere, screen: "project", task: "TF-3" });
  assert.deepEqual(readAppLocation("?project=TF&view=board&phase=2&task=TF-3"), { screen: "project", project: "TF", task: "TF-3", view: "board", phase: "2" });
  assert.equal(readAppLocation("?project=TF&view=inbox").screen, "project");
  assert.equal(readAppLocation("?project=TF&view=nope").view, null);
});

test("historyAction adds an entry for each change of screen", () => {
  const board = at("?project=TF&view=board");
  for (const next of [at(""), at("?view=inbox"), at("?settings=account"), at("?project=TF&view=list"), at("?project=OP&view=board"), at("?project=TF&view=board&task=TF-3"), at("?project=TF&view=board", "TODO")]) {
    assert.equal(historyAction(board, next), "push", next.href);
    assert.equal(historyAction(next, board), "push", next.href);
  }
});

test("historyAction updates the entry for details of the same screen", () => {
  assert.equal(historyAction(at("?project=TF&view=board"), at("?project=TF&view=board")), "none");
  assert.equal(historyAction(at("?project=TF&view=board"), at("?project=TF&view=board&phase=2")), "replace");
  assert.equal(historyAction(at("?project=TF&view=board", "TODO"), at("?project=TF&view=board", "TODO")), "none");
  assert.equal(historyAction(at("?project=TF&view=board", "TODO"), at("?project=TF&view=board", "BACKLOG")), "replace");
  assert.equal(historyAction(at("?settings=account"), at("?settings=agents&agent=a1")), "replace");
  assert.equal(historyAction(at(""), at("?projects=archived")), "replace");
});

test("the page links an installable manifest whose icons exist at their declared size", () => {
  const web = new URL("../", import.meta.url);
  const html = readFileSync(new URL("index.html", web), "utf8");
  assert.match(html, /<link rel="manifest" href="\/manifest\.webmanifest" \/>/);
  assert.match(html, /<meta name="theme-color" media="\(max-width: 650px\)" content="#111827" \/>/);

  const file = (path: string) => new URL(`public${path}`, web);
  for (const [, href] of html.matchAll(/<link [^>]*href="([^"]+)"/g)) assert.ok(existsSync(file(href!)), href);
  const pngSize = (path: string) => { const png = readFileSync(file(path)); return `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`; };
  assert.equal(pngSize("/apple-touch-icon.png"), "180x180");

  const manifest = JSON.parse(readFileSync(file("/manifest.webmanifest"), "utf8"));
  assert.equal(manifest.display, "standalone");
  for (const icon of manifest.icons) {
    if (icon.type === "image/png") assert.equal(pngSize(icon.src), icon.sizes);
    else assert.ok(existsSync(file(icon.src)));
  }
  for (const size of ["192x192", "512x512"]) assert.ok(manifest.icons.some((icon: { sizes: string }) => icon.sizes === size));
});
