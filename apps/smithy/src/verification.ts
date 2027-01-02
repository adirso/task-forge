import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { ApiClient } from "./api.js";
import type { SandboxPolicy } from "./sandbox.js";
import { setupWorktree, type Setup } from "./setup.js";

export type Verification = { commands: string[]; digest: string };
type Publication = { status: string; branch: string; headSha: string };

export function warnings(diff: string) {
  const flags = new Set<string>();
  let file = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) file = line;
    if (/^-(?!--)/.test(line) && /(?:tests?\/|__tests__|[._-](?:test|spec)\.|test_)/i.test(file)
      && /^(?:-\s*(?:export |async )?(?:def test_|(?:it|test|describe)\s*[(.])|-\s*(?:assert|expect)\b)/.test(line)) flags.add("Removed tests or assertions");
    if (line.startsWith("deleted file mode") && /tests?\/|[._-](?:test|spec)\.|test_/i.test(file)) flags.add("Deleted test file");
    if (/^\+.*(?:\.(?:skip|only|todo)\b|@Disabled|pytest\.mark\.|(?:xit|xtest|xdescribe)\()/.test(line)) flags.add("Skipped or focused tests");
    if (/^\+.*(?:eslint-disable|@ts-(?:ignore|nocheck)|noqa)/.test(line)
      || (/tsconfig|eslint|biome\.json|pyproject\.toml/i.test(file) && (/^\+.*(?:false|off|warn|:\s*0|ignore|exclude|skipLibCheck)/i.test(line)
        || /^-(?!--).*(?:true|error|strict|extends|:\s*2)/i.test(line)))) flags.add("Possible lint or type rule relaxation");
  }
  return [...flags];
}

const run = promisify(execFile);
export async function verify(repo: string, publication: Publication, base: string, policy: Verification,
  sandbox: SandboxPolicy, signal: AbortSignal, setup?: Setup, execute?: Parameters<typeof setupWorktree>[5]) {
  const { branch, headSha } = publication;
  const git = async (...args: string[]) => (await run("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd: repo, timeout: 60000, maxBuffer: 16 * 1024 * 1024,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK, GIT_TERMINAL_PROMPT: "0" },
  })).stdout;
  let root: string | undefined;
  let flags: string[] = [];
  let stage = "checking publication";
  try {
    if (!/^[a-f0-9]{40}$/.test(headSha)) throw new Error();
    await git("check-ref-format", "refs/heads/" + branch);
    const ref = "refs/heads/" + branch;
    const remoteHead = async () => (await git("ls-remote", "--heads", "origin", ref)).trim() === headSha + "\t" + ref ? headSha : null;
    if (await remoteHead() !== headSha) throw new Error();
    root = await mkdtemp(path.join(repo, ".smithy-worktrees", "verify-"));
    const cwd = path.join(root, "checkout");
    await git("worktree", "add", "--detach", cwd, headSha);
    stage = "scanning diff";
    flags = warnings(await git("diff", "--no-ext-diff", "--no-textconv", "--no-renames", "-U0", "refs/remotes/origin/" + base + "..." + headSha, "--"));
    stage = "preparing offline checks";
    await setupWorktree(repo, cwd, {
      commands: policy.commands, copyIgnored: setup?.copyIgnored ?? [], readPaths: setup?.readPaths ?? [],
      cleanup: false, disposableIgnored: [], networkAllow: [],
    }, sandbox, signal, execute);
    stage = "rechecking publication";
    if (await remoteHead() !== headSha) throw new Error();
    return { status: "PASS", summary: [policy.commands.length + " checks passed", ...flags].join(". ") };
  } catch (error) {
    const detail = error instanceof Error && /^Smithy worktree setup failed during command \d+/.test(error.message)
      ? error.message.replace("Smithy worktree setup failed during ", "") : stage;
    return { status: "FAIL", summary: ["Failed during " + detail, ...flags].join(". ") };
  } finally {
    if (root) {
      await git("worktree", "remove", "--force", path.join(root, "checkout")).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  }
}

// The provider owns the transition. Start on publication while it waits, then
// drain once on exit for providers that finish immediately after publishing.
export function watchPublication(api: Pick<ApiClient, "request">, runId: string, policy: Verification,
  check: (publication: Publication) => ReturnType<typeof verify>) {
  const url = "/api/runs/" + runId;
  const checked = new Map<string, string>();
  async function poll() {
    const { handoff } = await api.request(url + "/handoff") as { handoff?: Publication };
    if (handoff?.status !== "PUBLISHED") return;
    const { headSha } = handoff;
    if (checked.has(headSha)) return checked.get(headSha);
    const result = await check(handoff);
    await api.request(url + "/artifacts", { method: "POST", body: JSON.stringify({
      type: "TOOL_OUTCOME", headSha, name: policy.digest, mediaType: "application/json",
      metadata: { tool: "verified by runner", ...result },
      data: Buffer.from(JSON.stringify({ policy: policy.digest, headSha, ...result })).toString("base64"),
    }) });
    checked.set(headSha, result.status);
    return result.status;
  }
  let active: Promise<unknown> | undefined;
  const timer = setInterval(() => {
    active ??= poll().catch(() => undefined).finally(() => { active = undefined; });
  }, 3000);
  return async () => {
    clearInterval(timer);
    await active;
    return poll();
  };
}
