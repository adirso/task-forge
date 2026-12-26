import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { installationToken } from "../src/credentials.js";

test("installation credentials refresh before expiry and never reuse an expired token", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  let clock = Date.parse("2026-01-01T00:00:00Z"), requests = 0;
  const token = installationToken({ appId: "1", installationId: "2", privateKey }, async (_url, init) => {
    requests++;
    assert.equal(init?.redirect, "error");
    return Response.json({ token: `test-token-${requests}`, expires_at: new Date(clock + 3600_000).toISOString() });
  }, () => clock);
  assert.equal(await token(), "test-token-1");
  assert.equal(await token(), "test-token-1");
  clock += 3400_000;
  assert.equal(await token(), "test-token-2");
  assert.equal(requests, 2);
});
