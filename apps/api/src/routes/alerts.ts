import type { FastifyInstance } from "fastify";
import { alertChannelSchema, alertPreferenceSchema, type UserKind } from "@taskforge/contracts";
import { AlertApplicationService, type AlertChannel } from "../application/alert-service.js";
import type { TokenScope } from "../application/context.js";
import { config } from "../config.js";
import { db } from "../db/database.js";
import { createUnitOfWork } from "../infrastructure/database.js";
import { rateLimited } from "../lib/rate-limit.js";
import { recordSecurityAudit } from "../lib/security-audit.js";
import { decryptSecret, encryptSecret } from "../lib/token-crypto.js";

const context = (request: { authUser: { id: string; kind: UserKind; role: "ADMIN" | "MEMBER"; name: string; tokenScopes: string[] | null } }) => ({ actor: { userId: request.authUser.id, kind: request.authUser.kind, role: request.authUser.role, name: request.authUser.name, tokenScopes: (request.authUser.tokenScopes ?? null) as TokenScope[] | null } });

export async function alertRoutes(app: FastifyInstance, options: { channel: AlertChannel }) {
  const service = new AlertApplicationService(createUnitOfWork(db), options.channel, {
    encrypt: (value) => encryptSecret(value, config.tokenEncryptionKey),
    decrypt: (value) => decryptSecret(value, config.tokenEncryptionKey),
  });
  app.addHook("preHandler", app.authenticate);
  // These routes make TaskForge call the channel, so every use counts toward the limit, not only failures.
  app.addHook("preHandler", async (request, reply) => {
    if (request.method !== "POST" && request.method !== "PUT") return;
    const key = `alerts:${request.authUser.id}`;
    if (rateLimited(reply, app.securityRateLimiter.check(key))) return reply;
    app.securityRateLimiter.failure(key);
  });
  app.addHook("onResponse", async (request, reply) => {
    if (request.method === "GET" || !request.url.includes("/channel")) return;
    await recordSecurityAudit({ action: "alert_channel", outcome: reply.statusCode === 429 ? "throttled" : reply.statusCode < 400 ? "success" : "failure", ip: request.ip, userId: request.authUser?.id ?? null });
  });

  app.get("/", { schema: { tags: ["Alerts"], summary: "Read the current person's alert settings" } }, async (request) => ({ alerts: await service.preferences(context(request)) }));
  app.patch("/", { schema: { tags: ["Alerts"], summary: "Turn the current person's alerts on or off" } }, async (request) => ({ alerts: await service.setEnabled(context(request), alertPreferenceSchema.parse(request.body).enabled) }));
  app.post("/link", { schema: { tags: ["Alerts"], summary: "Start connecting a Telegram chat" } }, async (request) => service.startLink(context(request)));
  app.post("/link/check", { schema: { tags: ["Alerts"], summary: "Finish connecting after pressing Start in Telegram" } }, async (request) => ({ alerts: await service.checkLink(context(request)) }));
  app.delete("/link", { schema: { tags: ["Alerts"], summary: "Disconnect the Telegram chat" } }, async (request) => ({ alerts: await service.disconnect(context(request)) }));
  app.post("/test", { schema: { tags: ["Alerts"], summary: "Send a test alert to yourself" } }, async (request) => { await service.sendTest(context(request)); return { sent: true }; });

  app.get("/channel", { schema: { tags: ["Alerts"], summary: "Read the alert bot (administrators)" } }, async (request) => ({ channel: await service.channelInfo(context(request)) }));
  app.put("/channel", { schema: { tags: ["Alerts"], summary: "Set up the alert bot (administrators)" } }, async (request) => ({ channel: await service.saveChannel(context(request), alertChannelSchema.parse(request.body)) }));
  app.delete("/channel", { schema: { tags: ["Alerts"], summary: "Remove the alert bot and disconnect everyone (administrators)" } }, async (request, reply) => { await service.removeChannel(context(request)); return reply.code(204).send(); });
  app.get("/deliveries", { schema: { tags: ["Alerts"], summary: "List recent alerts and failures (administrators)" } }, async (request) => ({ deliveries: await service.deliveries(context(request)) }));
}
