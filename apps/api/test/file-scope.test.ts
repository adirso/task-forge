import assert from "node:assert/strict";
import test from "node:test";
import { overlaps } from "@taskforge/contracts";
import { warnings } from "../src/application/file-scope.js";

test("patterns respect directory boundaries and intersect other patterns", () => {
  assert.ok(overlaps("src/**/*.ts", "src/main.ts"));
  assert.ok(overlaps("src/**/*.ts", "src/lib/test?.*"));
  assert.ok(!overlaps("src/*.ts", "src/lib/main.ts"));
  assert.ok(!overlaps("src/**/*.ts", "src/**/*.js"));
  assert.ok(!overlaps("test?.ts", "test12.ts"));
});

test("both tasks see planned and actual overlaps until either is released", () => {
  const a = { id: "a", projectId: "p", title: "A", number: 1, assigneeId: null, status: "IN_PROGRESS" as const, pullRequestState: null, expectedFiles: ["src/**"] };
  const b = { ...a, id: "b", title: "B", number: 2, status: "APPROVED" as const, expectedFiles: ["src/a"] };
  const changed = new Map([["b", ["src/b"]]]);
  const paths = ["src/a", "src/b"];
  assert.deepEqual(warnings(a, [b], changed), [{ number: 2, title: "B", paths }]);
  assert.deepEqual(warnings(b, [a], changed), [{ number: 1, title: "A", paths }]);
  for (const patch of [{ status: "DONE" }, { status: "CANCELLED" }, { pullRequestState: "MERGED" }] as const) {
    const finished = { ...b, ...patch };
    assert.deepEqual(warnings(a, [finished], changed), []);
    assert.deepEqual(warnings(finished, [a], changed), []);
  }
});
