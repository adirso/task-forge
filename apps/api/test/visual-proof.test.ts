import assert from "node:assert/strict";
import test from "node:test";
import { isUiFile, missingCaptures, type ProofEvidence } from "../src/application/visual-proof.js";

const changed = (files: string[], added?: string[]): ProofEvidence => ({ type: "CHANGED_FILES", name: "Changed files", metadata: { files, ...(added ? { added } : {}) } });
const capture = (stage?: "BEFORE" | "AFTER", name = "Settings page"): ProofEvidence => ({ type: "SCREENSHOT", name, metadata: stage ? { stage } : {} });

test("UI files are recognised and tests, stories, and backend code are not", () => {
  for (const file of ["apps/web/src/App.tsx", "src/Button.jsx", "src/a.module.css", "styles/x.SCSS", "index.html", "src/A.vue", "src/A.svelte", "public/app.js", "pages/home.ts", "components/nav.mjs"]) assert.equal(isUiFile(file), true, file);
  for (const file of ["apps/api/src/app.ts", "README.md", "src/App.test.tsx", "src/App.spec.jsx", "src/App.stories.tsx", "tests/page.html", "src/__tests__/App.tsx", "e2e/page.tsx", "pages/api/users.ts", "src/components/hook.ts", "package.json"]) assert.equal(isUiFile(file), false, file);
});

test("changes without UI files need no captures", () => {
  assert.deepEqual(missingCaptures([]), []);
  assert.deepEqual(missingCaptures([changed(["apps/api/src/app.ts"])]), []);
});

test("edited UI needs before and after captures", () => {
  assert.deepEqual(missingCaptures([changed(["src/App.tsx"])]), ["BEFORE", "AFTER"]);
  assert.deepEqual(missingCaptures([changed(["src/App.tsx"]), capture("AFTER")]), ["BEFORE"]);
  assert.deepEqual(missingCaptures([changed(["src/App.tsx"]), capture("BEFORE")]), ["AFTER"]);
  assert.deepEqual(missingCaptures([changed(["src/App.tsx"]), capture("BEFORE"), capture("AFTER")]), []);
});

test("new UI needs only an after capture, unless existing UI changed too", () => {
  assert.deepEqual(missingCaptures([changed(["src/New.tsx"], ["src/New.tsx"])]), ["AFTER"]);
  assert.deepEqual(missingCaptures([changed(["src/New.tsx", "src/App.css"], ["src/New.tsx"])]), ["BEFORE", "AFTER"]);
});

test("every changed-files record for the head counts", () => {
  assert.deepEqual(missingCaptures([changed(["README.md"]), changed(["src/App.tsx"])]), ["BEFORE", "AFTER"]);
  assert.deepEqual(missingCaptures([changed(["src/New.tsx"]), changed(["src/New.tsx"], ["src/New.tsx"])]), ["AFTER"]);
});

test("captures without a declared stage are classified by name", () => {
  assert.deepEqual(missingCaptures([changed(["src/App.tsx"]), capture(undefined, "before-settings.png"), capture(undefined, "Beforehand view")]), []);
});
