import assert from "node:assert/strict";
import test from "node:test";
import { createLatestOnly, createRequestId } from "../src/lib/inbox.js";

test("request ids work without a secure context, where crypto.randomUUID is missing", () => {
  const insecure = { getRandomValues: crypto.getRandomValues.bind(crypto) };
  const first = createRequestId(insecure);
  assert.match(first, /^[0-9a-f]{32}$/);
  assert.notEqual(first, createRequestId(insecure));
});

test("a slow response cannot overwrite a newer one", async () => {
  const applied: string[] = [];
  const latest = createLatestOnly<string>((value) => applied.push(value));
  let finishSlow!: (value: string) => void;
  const slow = latest(() => new Promise<string>((resolve) => { finishSlow = resolve; }));
  await latest(async () => "new");
  finishSlow("stale");
  await slow;
  assert.deepEqual(applied, ["new"]);
});
