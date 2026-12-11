import assert from "node:assert/strict";
import test from "node:test";
import { copyText } from "../src/lib/clipboard.js";

test("copyText uses the clipboard API when the browser provides it", async () => {
  let copied = "";
  await copyText("link", { writeText: async (value) => { copied = value; } }, () => { throw new Error("unused"); });
  assert.equal(copied, "link");
});

test("copyText falls back on plain-HTTP origins and reports failure", async () => {
  let copied = "";
  await copyText("link", undefined, (value) => { copied = value; return true; });
  assert.equal(copied, "link");
  await assert.rejects(() => copyText("link", undefined, () => false), /clipboard/i);
});
