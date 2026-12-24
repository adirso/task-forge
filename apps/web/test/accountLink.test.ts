import assert from "node:assert/strict";
import test from "node:test";
import { readAccountLink } from "../src/lib/accountLink.js";
import { userLabel } from "../src/lib/userKind.js";

test("invite and reset links are recognised, and nothing else is", () => {
  assert.equal(readAccountLink("#invite=abc_DEF-123"), "abc_DEF-123");
  assert.equal(readAccountLink("#reset=abc"), "abc");
  for (const hash of ["", "#", "#invite=", "#other=abc", "#invite=a b", "#invite=<script>"]) assert.equal(readAccountLink(hash), null, hash);
});

test("a deactivated person is marked where their name still appears", () => {
  assert.equal(userLabel({ name: "Dana", deactivatedAt: null }), "Dana");
  assert.equal(userLabel({ name: "Dana", deactivatedAt: "2026-12-24T00:00:00.000Z" }), "Dana (deactivated)");
});
