import { z } from "zod";
import { CommentMissing, CommentRejected, type IssueTracker } from "../application/issue-import.js";
import { ValidationError } from "../application/errors.js";

export const intakeConfig = z.object({
  projectId: z.string().uuid(),
  repository: z.string().regex(/^[a-z0-9-]+\/[a-z0-9_-][a-z0-9_.-]*$/i).max(200).toLowerCase(),
  label: z.string().trim().min(1).max(50),
  status: z.enum(["REFINING", "BACKLOG"]).default("REFINING"),
  comments: z.boolean().default(false),
});

const issueSchema = z.object({
  number: z.number().int().positive(), state: z.string(), pull_request: z.unknown().optional(),
  labels: z.array(z.object({ name: z.string() })), title: z.string(), body: z.string().nullable(),
});
const eventSchema = z.object({
  event: z.string(), label: z.object({ name: z.string() }).nullish(),
  actor: z.object({ login: z.string(), id: z.number() }).nullish(),
});

export function githubIssues({ repository, label }: z.infer<typeof intakeConfig>, token: string): IssueTracker {
  const matches = (name?: string) => name?.toLowerCase() === label.toLowerCase();
  async function request(path: string, method = "GET", body?: string) {
    const response = await fetch("https://api.github.com/repos/" + repository + path, {
      method, redirect: "error", signal: AbortSignal.timeout(15000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify({ body }),
    });
    if (response.status === 404 && path.startsWith("/collaborators/")) return null;
    if (response.status === 404 && path.startsWith("/issues/comments/")) throw new CommentMissing("Status comment unavailable");
    if (method === "POST" && response.status >= 400 && response.status < 500) {
      throw new CommentRejected("GitHub rejected the status comment (" + response.status + ")");
    }
    if (!response.ok) throw new ValidationError("GitHub issue request failed (" + response.status + ")");
    return response.json();
  }
  async function* pages(path: string, params: Record<string, string> = {}) {
    for (let page = 1; ; page++) {
      const query = new URLSearchParams({ ...params, page: String(page), per_page: "100" });
      const rows = z.array(z.unknown()).parse(await request(path + "?" + query));
      yield* rows;
      if (rows.length < 100) break;
    }
  }
  return {
    async *openIssues() {
      for await (const row of pages("/issues", { state: "open", labels: label })) {
        const issue = issueSchema.parse(row);
        if (issue.state !== "open" || issue.pull_request || !issue.labels.some(l => matches(l.name))) continue;
        yield { ...issue, body: issue.body ?? "", url: `https://github.com/${repository}/issues/${issue.number}` };
      }
    },
    async trustedLabel(number) {
      let actor;
      for await (const row of pages(`/issues/${number}/events`)) {
        const event = eventSchema.parse(row);
        if (!matches(event.label?.name)) continue;
        if (event.event === "labeled") actor = event.actor;
        if (event.event === "unlabeled") actor = null;
      }
      if (!actor || !/^[\w-]+$/.test(actor.login)) return false;
      const result = await request("/collaborators/" + actor.login + "/permission");
      return result?.user?.id === actor.id && ["admin", "maintain", "write"].includes(result.permission);
    },
    async comment(number, body, id) {
      if (id && (await request("/issues/comments/" + id)).body === body) return id;
      const row = id ? await request("/issues/comments/" + id, "PATCH", body)
        : await request(`/issues/${number}/comments`, "POST", body);
      return String(z.number().int().positive().parse(row.id));
    },
  };
}
