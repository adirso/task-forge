import { createHash } from "node:crypto";
import type { LessonDecision, ProjectLesson } from "@taskforge/contracts";
import type { RepositorySet, UnitOfWork } from "./repositories.js";
import type { RequestContext } from "./context.js";
import { ForbiddenError, NotFoundError } from "./errors.js";
import { projectAccess } from "./resource-services.js";
import { redact } from "./redact.js";

export function cleanLesson(value: string) {
  return redact(value.replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\beyJ[\w-]*\.[\w-]+\.[\w-]+|\bBearer\s+\S+|\b(?:sk-|github_pat_)[\w-]+|(?:\/Users\/|\/home\/|\/private\/)[^\s]+/gi, "[REDACTED]")
    .replace(/["']?[\w-]*(?:password|secret|token|api[_-]?key)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, "[REDACTED]"))
    .replace(/\s+/g, " ").trim().slice(0, 300);
}

export function causeId(summary: string) {
  return createHash("sha256").update(cleanLesson(summary).toLowerCase().replace(/[.!]+$/, "")).digest("hex");
}

type Lessons = RepositorySet["lessons"];
export function matchingLessons(rows: Awaited<ReturnType<Lessons["decisions"]>>, type: string, role: string, files: string[]) {
  return rows.filter(({ decision: d }) => d.status === "APPROVED" && (!d.taskType || d.taskType === type)
    && (!d.role || d.role === role) && (!d.path || files.some(file => file === d.path || file.startsWith(d.path + "/"))))
    .slice(0, 5).map(({ id, decision }) => ({ id, text: cleanLesson(decision.text) }));
}

export async function listLessons(repo: Lessons, project: string) {
  const groups = new Map<string, { text: string; tasks: Map<string, string> }>();
  for (const signal of await repo.signals(project)) {
    const text = cleanLesson(signal.summary);
    if (!text) continue;
    const id = causeId(text);
    const group = groups.get(id) ?? { text, tasks: new Map<string, string>() };
    const previous = group.tasks.get(signal.task);
    if (previous === undefined || previous < signal.at) group.tasks.set(signal.task, signal.at);
    groups.set(id, group);
  }
  const decisions = new Map((await repo.decisions(project)).map(row => [row.id, row]));
  for (const [id, d] of decisions) if (!groups.has(id)) groups.set(id, { text: d.decision.text, tasks: new Map() });
  const usage = decisions.size ? await repo.usage(project) : [];
  const lessons: ProjectLesson[] = [];
  for (const [id, group] of groups) {
    const d = decisions.get(id)?.decision;
    if (!d && group.tasks.size < 2) continue;
    const included = usage.filter(pack => pack.ids.includes(id));
    const uses = new Set(included.map(pack => pack.run)).size;
    const returns = new Set(included.filter(pack => (group.tasks.get(pack.task) ?? "") > pack.at).map(pack => pack.task)).size;
    const latest = included.reduce((at, pack) => pack.at > at ? pack.at : at, "");
    const advice = d?.status !== "APPROVED" ? "" :
      Date.parse(latest || decisions.get(id)!.at) < Date.now() - 30 * 86400000
        ? "Consider removing this lesson after 30 days without use."
        : uses >= 5 || returns >= 2 ? "Consider adding a lint rule or regression test." : "";
    lessons.push({ id, text: group.text, status: "SUGGESTED", taskType: null, role: null, path: null, ...d, tasks: group.tasks.size, uses, returns, advice });
  }
  return lessons;
}

export class LessonService {
  constructor(private readonly work: UnitOfWork) {}
  async review(context: RequestContext, project: string, change?: { id: string; decision: LessonDecision }) {
    return this.work.run(async r => {
      const { ownerId } = await projectAccess(r, context, project);
      const actor = context.actor;
      const canManage = actor.kind === "HUMAN" && actor.session === true && actor.tokenScopes === null && (actor.role === "ADMIN" || actor.userId === ownerId);
      if (change) {
        if (!canManage) throw new ForbiddenError("Only signed-in human project owners and administrators can decide lessons");
        const lesson = (await listLessons(r.lessons, project)).find(item => item.id === change.id);
        if (!lesson || lesson.status === "REJECTED") throw new NotFoundError("Active lesson");
        const decision = { ...change.decision, text: cleanLesson(change.decision.text) };
        await r.lessons.decide(project, lesson.id, decision, actor.userId, new Date().toISOString());
      }
      return { canManage, lessons: await listLessons(r.lessons, project) };
    });
  }
}
