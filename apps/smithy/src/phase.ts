import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
async function command(cwd: string, tool: string, args: string[]) {
  try {
    return (await execute(tool, args, { cwd, timeout: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })).stdout.trim();
  } catch {
    throw new Error(tool === "git" ? "Could not ensure the phase branch on origin" : "Could not verify the published pull request base");
  }
}

export function phasePrompt(base: string) {
  if (!/^phase\/[a-z0-9-]+-\d+$/.test(base)) throw new Error("Missing or invalid active phase branch");
  return `Open the task pull request with gh pr create --base ${base}. Retarget an existing PR with the wrong base using gh pr edit <number> --base ${base}. Verify its base before requesting review.`;
}

export async function ensurePhase(cwd: string, base: string) {
  const git = (...args: string[]) => command(cwd, "git", args);
  const ref = "refs/heads/" + base;
  const exists = async () => Boolean(await git("ls-remote", "--heads", "origin", ref));
  if (await exists()) return;
  await git("fetch", "--no-tags", "origin", "refs/heads/main:refs/remotes/origin/main");
  try {
    // Create only. A concurrent runner may already have pushed work to this branch.
    await git("push", "--force-with-lease=" + ref + ":", "origin", "refs/remotes/origin/main:" + ref);
  } catch (error) {
    if (!await exists()) throw error;
  }
}

export async function verifyPhase(cwd: string, url: string | null | undefined, base: string, read = command) {
  if (!url || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+\/?$/.test(url)) throw new Error("Published GitHub PR URL is missing or invalid");
  const actual = await read(cwd, "gh", ["pr", "view", url, "--json", "baseRefName", "--jq", ".baseRefName"]);
  if (actual !== base) throw new Error(`Published pull request has the wrong base. Retarget it to ${base}.`);
}
