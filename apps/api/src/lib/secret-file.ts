import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Read a secret from a file. An empty file is an error, so a failed write can never weaken a secret. */
export function readSecretFile(filePath: string) {
  const secret = fs.readFileSync(filePath, "utf8").trim();
  if (!secret) throw new Error(`Secret file is empty: ${filePath}`);
  return secret;
}

/** Create a random secret on first start and keep the existing one afterwards. */
export function ensureSecretFile(filePath: string) {
  if (!fs.existsSync(filePath)) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(filePath, randomBytes(48).toString("base64url"), { mode: 0o600, flag: "wx" });
  }
  readSecretFile(filePath);
}
