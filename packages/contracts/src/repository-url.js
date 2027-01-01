/** @param {string} value */
export function normalizeScpUrl(value) {
  const match = /^git@([a-zA-Z0-9][\w.-]*):([\w.-]+(?:\/[\w.-]+)+)$/.exec(value);
  if (!match || match[2].split("/").some(part => part === "." || part === "..")) return value;
  return "ssh://git@" + match[1] + "/" + match[2] + (value.endsWith(".git") ? "" : ".git");
}
