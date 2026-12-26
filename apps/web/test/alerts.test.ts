import assert from "node:assert/strict";
import test from "node:test";
import type { AlertDelivery } from "@taskforge/contracts";
import { alertSubject, describeAlertDelivery, opensOnlyHere } from "../src/lib/alerts.js";

const delivery: AlertDelivery = { id: "1", channel: "TELEGRAM", userId: "u", userName: "Dana", itemType: "AGENT_QUESTION", projectKey: "TAS", phaseNumber: null, taskNumber: 7, status: "DELIVERED", attemptCount: 1, nextAttemptAt: "", lastError: null, deliveredAt: "", createdAt: "", updatedAt: "" };

test("an alert's outcome says what happened and why", () => {
  assert.equal(describeAlertDelivery(delivery), "Sent");
  assert.equal(describeAlertDelivery({ ...delivery, status: "PENDING", attemptCount: 0 }), "Waiting to send");
  assert.equal(describeAlertDelivery({ ...delivery, status: "RETRYING", attemptCount: 2, lastError: "Could not reach Telegram" }), "Trying again after 2 attempts: Could not reach Telegram");
  assert.equal(describeAlertDelivery({ ...delivery, status: "FAILED", lastError: "Blocked" }), "Failed after 1 attempt: Blocked");
  assert.equal(describeAlertDelivery({ ...delivery, status: "CANCELLED" }), "Not needed any more");
});

test("an alert names its task, or the server problem it is about", () => {
  assert.equal(alertSubject(delivery), "TAS-7 · Agent question");
  assert.equal(alertSubject({ projectKey: "TAS", phaseNumber: 2, taskNumber: null, itemType: "PHASE_COMPLETE" }), "TAS Phase 2 · Phase complete");
  assert.equal(alertSubject({ projectKey: null, phaseNumber: null, taskNumber: null, itemType: "BACKUP_FAILED" }), "Failed backup");
});

test("addresses that only work on this computer are recognised", () => {
  for (const url of ["http://localhost:5173", "http://127.0.0.1:8080", "http://[::1]:4000"]) assert.equal(opensOnlyHere(url), true, url);
  for (const url of ["http://192.168.1.20:5173", "https://tasks.example.com", "not a url"]) assert.equal(opensOnlyHere(url), false, url);
});
