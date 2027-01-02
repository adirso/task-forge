import { execFileSync } from "node:child_process";

const mode = process.argv.find((arg) => arg.startsWith("--mode="))?.slice("--mode=".length) ?? process.env.FAKE_PROVIDER_MODE ?? "success";
const args = process.argv.slice(2).join(" ");

if (mode === "timeout") {
  setTimeout(() => {}, 60_000);
} else if (mode === "agent") {
  // Do the assigned step through the API, as the prompt asks a real agent to. The first review always finds a problem.
  const { TASKFORGE_API_URL: apiUrl, TASKFORGE_TOKEN: token, TASKFORGE_RUN_ID: runId, TASKFORGE_TASK_ID: taskId } = process.env;
  const call = async (method, route, body) => {
    const response = await fetch(`${apiUrl}/api${route}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
    if (!response.ok) throw new Error(`${method} ${route} returned ${response.status}: ${await response.text()}`);
    return response.json();
  };
  const git = (...command) => execFileSync("git", command, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const moveTo = (status) => call("PATCH", `/tasks/${taskId}`, { status, runId });
  const { kind, controlVersion } = (await call("GET", `/tasks/${taskId}/runs`)).runs.find((run) => run.id === runId);
  if (kind === "REVIEW") {
    await moveTo("IN_REVIEW");
    const { finding } = await call("POST", `/tasks/${taskId}/findings`, { severity: "P2", title: "Missing case", body: "Handle the empty case.", runId });
    await call("POST", `/findings/${finding.id}/disposition`, { disposition: "FIX_NEEDED", reason: "It must be handled before merging." });
  } else if (kind === "RE_REVIEW") {
    await moveTo("APPROVED");
  } else {
    const branch = `agent/${taskId}`;
    await moveTo(kind === "FIX" ? "FIX_IN_PROGRESS" : "IN_PROGRESS");
    if (kind === "IMPLEMENTATION") git("switch", "-c", branch);
    git("commit", "--allow-empty", "-m", kind);
    git("push", "origin", branch);
    const headSha = git("rev-parse", "HEAD");
    const metadata = { files: ["notes.txt"], added: [] };
    await call("POST", `/runs/${runId}/artifacts`, { type: "CHANGED_FILES", name: "Changed files", headSha, mediaType: "application/json", data: Buffer.from(JSON.stringify(metadata)).toString("base64"), metadata });
    await call("PUT", `/runs/${runId}/handoff`, { branch, headSha, branchPublished: true, pullRequestUrl: "https://github.com/example/repo/pull/1", pullRequestTitle: "Example change", pullRequestState: "OPEN", status: "PUBLISHED", controlVersion });
    await moveTo(kind === "FIX" ? "RE_REVIEW" : "READY_FOR_REVIEW");
  }
} else if (mode === "missing-auth") {
  process.stderr.write("authentication required token=tf_fake_secret\n");
  process.exitCode = 1;
} else {
  process.stdout.write(`token=tf_fake_secret provider-output ${args}\n`);
  process.stderr.write("progress: ready\n");
}
