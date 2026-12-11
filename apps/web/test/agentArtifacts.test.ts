import assert from "node:assert/strict";
import test from "node:test";
import type { AgentArtifact } from "@taskforge/contracts";
import { artifactProvenance, artifactTypeLabel, isRecording, visualProof } from "../src/lib/agentArtifacts.js";

test("agent artifact provenance is concise and deterministic", () => {
  const artifact = { type: "TEST_RESULT", headSha: "a".repeat(40), contentHash: "b".repeat(64), size: 42 } as AgentArtifact;
  assert.equal(artifactTypeLabel(artifact.type), "Test result");
  assert.equal(artifactProvenance(artifact), "aaaaaaaaaaaa · sha256:bbbbbbbbbbbb · 42 bytes");
});

const capture = (id: string, input: Partial<AgentArtifact> = {}) => ({ id, type: "SCREENSHOT", name: id, mediaType: "image/png", headSha: "a".repeat(40), createdAt: `2026-01-01T00:00:0${id.slice(-1)}.000Z`, metadata: {}, ...input }) as AgentArtifact;

test("visual proof groups the newest commit's captures into before and after", () => {
  const artifacts = [
    capture("after-4"), capture("before-3"), capture("c-2", { metadata: { stage: "BEFORE" } }),
    capture("old-1", { headSha: "b".repeat(40) }), capture("tests-5", { type: "TEST_RESULT", headSha: "c".repeat(40) }),
  ];
  const proof = visualProof(artifacts)!;
  assert.equal(proof.headSha, "a".repeat(40));
  assert.deepEqual(proof.before.map((item) => item.id), ["c-2", "before-3"]);
  assert.deepEqual(proof.after.map((item) => item.id), ["after-4"]);
});

test("a task without captures has no visual proof", () => {
  assert.equal(visualProof([]), null);
  assert.equal(visualProof([capture("t-1", { type: "COMMIT" })]), null);
});

test("recordings are told apart from screenshots", () => {
  assert.equal(isRecording(capture("v-1", { mediaType: "video/webm" })), true);
  assert.equal(isRecording(capture("s-1")), false);
});
