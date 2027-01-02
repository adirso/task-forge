import assert from "node:assert/strict";
import test from "node:test";
import { warnings, watchPublication } from "../src/verification.js";

test("flags weakened tests and rules independently of command success", () => {
  assert.deepEqual(warnings(`diff --git a/a.test.ts b/a.test.ts
-test("checks access", check);
+test.skip("checks access", check);
diff --git a/tests/auth.py b/tests/auth.py
deleted file mode 100644
diff --git a/tsconfig.json b/tsconfig.json
+  "strict": false`), ["Removed tests or assertions", "Skipped or focused tests", "Deleted test file", "Possible lint or type rule relaxation"]);
});

test("publication on provider exit still records failure against the published SHA", async () => {
  const headSha = "a".repeat(40);
  const finish = watchPublication({ async request(url, init) {
    if (url.endsWith("/handoff")) return { handoff: { status: "PUBLISHED", headSha } };
    const body = JSON.parse(String(init?.body));
    assert.equal(body.headSha, headSha);
    assert.equal(body.metadata.status, "FAIL");
    return {};
  } }, "run", { commands: ["check"], digest: "policy" }, async () => ({ status: "FAIL", summary: "failed" }));
  assert.equal(await finish(), "FAIL");
});
