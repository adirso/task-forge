import { captureStage, type AgentArtifact, type AgentArtifactType } from "@taskforge/contracts";

const labels: Record<AgentArtifactType, string> = {
  CHANGED_FILES: "Changed files", COMMIT: "Commit", TEST_RESULT: "Test result", COVERAGE: "Coverage", SCREENSHOT: "Screenshot",
  TOOL_OUTCOME: "Tool outcome", PROMPT: "Prompt", MODEL: "Model", EXECUTION_ENVIRONMENT: "Execution environment",
};

export function artifactTypeLabel(type: AgentArtifactType) { return labels[type]; }
export function artifactProvenance(artifact: AgentArtifact) { return `${artifact.headSha.slice(0, 12)} · sha256:${artifact.contentHash.slice(0, 12)} · ${artifact.size.toLocaleString()} bytes`; }
export function isRecording(artifact: AgentArtifact) { return artifact.mediaType.startsWith("video/"); }

/** Captures for the most recently captured commit, oldest first, so proof from different commits is never mixed. */
export function visualProof(artifacts: AgentArtifact[]) {
  const captures = artifacts.filter((artifact) => artifact.type === "SCREENSHOT").sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const headSha = captures.at(-1)?.headSha;
  if (!headSha) return null;
  const current = captures.filter((artifact) => artifact.headSha === headSha);
  return { headSha, before: current.filter((artifact) => captureStage(artifact) === "BEFORE"), after: current.filter((artifact) => captureStage(artifact) === "AFTER") };
}
