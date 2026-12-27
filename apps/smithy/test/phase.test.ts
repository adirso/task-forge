import assert from "node:assert/strict";
import { test } from "node:test";
import { phasePrompt, verifyPhase } from "../src/phase.js";

const base = "phase/tas-23";
const url = "https://github.com/example/repo/pull/12";

test("phase instructions cover new and existing PRs", () => {
  assert.match(phasePrompt(base), /create --base phase\/tas-23.*edit <number> --base phase\/tas-23/);
  assert.throws(() => phasePrompt("main"));
});

test("published PR verification checks the live GitHub base and fails closed", async () => {
  await verifyPhase(".", url, base, async (_, tool, args) => {
    assert.equal(tool, "gh");
    assert.deepEqual(args, ["pr", "view", url, "--json", "baseRefName", "--jq", ".baseRefName"]);
    return base;
  });
  await assert.rejects(verifyPhase(".", url, base, async () => "main"), /wrong base/);
  await assert.rejects(verifyPhase(".", null, base), /missing/);
});
