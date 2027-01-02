import type { ProjectReviewPolicy, TaskGate } from "@taskforge/contracts";
import { ValidationError } from "./errors.js";

export function requiresDiff(policy: ProjectReviewPolicy) {
  return Boolean(policy.protectedPaths?.length || policy.maxChangedFiles || policy.maxChangedLines);
}

// Wildcards never cross a slash unless ** occupies a whole segment.
function matches(pattern: string, path: string, separator: string): boolean {
  if (!pattern.includes("*")) return pattern === path;
  const parts = pattern.split(separator);
  const values = path.split(separator);
  let row = [true, ...values.map(() => false)];
  for (const part of parts) {
    const star = part === (separator ? "**" : "*");
    const next = [star && row[0]!];
    for (const [i, value] of values.entries()) {
      next.push(star ? Boolean(next[i] || row[i + 1]) :
        Boolean(row[i] && (separator ? matches(part, value, "") : part === value)));
    }
    row = next;
  }
  return Boolean(row[values.length]);
}

export function reviewRisk(policy: ProjectReviewPolicy, gate: TaskGate | null, url: string | null): NonNullable<TaskGate["risk"]> {
  const diff = gate?.delivery?.pullRequestUrl === url ? gate?.delivery?.diff : undefined;
  const matched = new Set<string>();
  const rules = (policy.protectedPaths ?? []).filter(rule => {
    const hits = diff?.paths.filter(path => matches(rule.pattern.toLowerCase(), path.toLowerCase(), "/")) ?? [];
    hits.forEach(path => matched.add(path));
    return hits.length > 0;
  });
  const blocked = !requiresDiff(policy) ? undefined :
    !diff ? "Waiting for a verified GitHub diff" :
    policy.maxChangedFiles && diff.files > policy.maxChangedFiles ? `Changed files exceed limit (${diff.files}/${policy.maxChangedFiles})` :
    policy.maxChangedLines && diff.lines > policy.maxChangedLines ? `Changed lines exceed limit (${diff.lines}/${policy.maxChangedLines})` : undefined;
  return {
    blocked, matched: [...matched],
    required: policy.requiredReviewerCount + Math.max(0, ...rules.map(rule => rule.additionalReviewers ?? 0)),
    named: [...new Set(rules.flatMap(rule => rule.reviewerAgentId ? [rule.reviewerAgentId] : []))],
    humanPending: rules.some(rule => rule.requireHuman) && !gate?.delivery?.humanApprovedBy,
  };
}

export function assertRisk(policy: ProjectReviewPolicy, gate: TaskGate | null, url: string | null) {
  if (!requiresDiff(policy)) return;
  const risk = reviewRisk(policy, gate, url);
  if (risk.blocked) throw new ValidationError(risk.blocked);
  if (risk.humanPending) throw new ValidationError("Protected paths require human approval");
  const eligible = new Set(gate?.approvals.filter(({ reviewerId }) =>
    (!policy.requireIndependentReview || (gate.implementationAgentId && reviewerId !== gate.implementationAgentId)) &&
    (!policy.allowedReviewerAgentIds.length || policy.allowedReviewerAgentIds.includes(reviewerId))
  ).map(a => a.reviewerId));
  if (!gate || gate.approvedHeadSha !== gate.headSha || eligible.size < risk.required || risk.named.some(id => !eligible.has(id)))
    throw new ValidationError("Current risk policy requires additional or named reviewers");
}
