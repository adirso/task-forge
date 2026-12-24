import assert from "node:assert/strict";
import test from "node:test";
import type { User } from "@taskforge/contracts";
import { assignableUsers, userKindLabel } from "../src/lib/userKind.js";

const user = (id: string, kind: User["kind"]): User => ({ id, kind, email: null, name: id, role: "MEMBER", avatarUrl: null, createdAt: "2026-12-24T00:00:00.000Z" });

test("each kind of identity has its own label", () => {
  assert.deepEqual((["HUMAN", "AGENT", "INTEGRATION"] as const).map(userKindLabel), ["Human", "Agent", "Integration"]);
});

test("integrations are not offered as assignees", () => {
  const users = [user("person", "HUMAN"), user("bot", "AGENT"), user("reports", "INTEGRATION")];
  assert.deepEqual(assignableUsers(users).map((item) => item.id), ["person", "bot"]);
});
