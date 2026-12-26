import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import Fastify from "fastify";
import { ZodError } from "zod";
import { ApplicationError } from "./application/errors.js";
import { config } from "./config.js";
import { db } from "./db/database.js";
import { createUnitOfWork } from "./infrastructure/database.js";
import { decryptSecret } from "./lib/token-crypto.js";
import { createBackup, verifyBackup } from "./backup.js";
import { BackupScheduler } from "./application/backup-scheduler.js";
import { AlertDispatcher } from "./application/alert-dispatcher.js";
import { AlertReader } from "./application/alert-reader.js";
import type { AlertChannel } from "./application/alert-service.js";
import { TelegramChannel } from "./lib/telegram.js";
import { WebhookDispatcher } from "./lib/webhook.js";
import { installAuth } from "./lib/auth.js";
import { authRoutes } from "./routes/auth.js";
import { projectRoutes } from "./routes/projects.js";
import { taskRoutes } from "./routes/tasks.js";
import { peopleRoutes } from "./routes/people.js";
import { userRoutes } from "./routes/users.js";
import { notificationRoutes } from "./routes/notifications.js";
import { alertRoutes } from "./routes/alerts.js";
import { inboxRoutes } from "./routes/inbox.js";
import { searchRoutes } from "./routes/search.js";
import { contextRoutes } from "./routes/context.js";
import { phaseRoutes } from "./routes/phases.js";
import { attachmentRoutes } from "./routes/attachments.js";
import { automationRoutes } from "./routes/automations.js";
import { activityRoutes } from "./routes/activity.js";
import { dashboardRoutes } from "./routes/dashboard.js";
import { expireAgentRuns, resumeWaitingAgentRuns, runRoutes } from "./routes/runs.js";
import { gateRoutes } from "./routes/gates.js";
import { findingRoutes } from "./routes/findings.js";
import { managementRoutes } from "./routes/management.js";
import { agentLogRoutes } from "./routes/agent-logs.js";
import { handoffRoutes } from "./routes/handoffs.js";
import { RateLimiter } from "./lib/rate-limit.js";
import { deliveryMonitorRoutes } from "./routes/delivery-monitor.js";
import { planRoutes } from "./routes/plans.js";
import { agentUsageRoutes } from "./routes/agent-usage.js";
import { artifactRoutes } from "./routes/artifacts.js";
import { backupRoutes } from "./routes/backup.js";
import type { ForceCycleDispatchOptions } from "./lib/force-cycle.js";

export async function buildApp(options: { startWebhookDispatcher?: boolean; forceCycleOptions?: ForceCycleDispatchOptions; alertChannel?: AlertChannel } = {}) {
  const app = Fastify({ logger: !process.env.TEST, trustProxy: config.trustedProxy });
  app.decorate("securityRateLimiter", new RateLimiter(config.rateLimitWindowMs, config.sensitiveRateLimit, config.rateLimitMaxBackoffMs));
  const webhookDispatcher = new WebhookDispatcher(createUnitOfWork(db), (ciphertext) => decryptSecret(ciphertext, config.tokenEncryptionKey), {
    allowedOrigins: config.webhookAllowedOrigins,
    logger: {
      info: (details, message) => app.log.info(details, message),
      warn: (details, message) => app.log.warn(details, message),
    },
  });
  const alertChannel = options.alertChannel ?? new TelegramChannel();
  const alertDispatcher = new AlertDispatcher(createUnitOfWork(db), alertChannel, (ciphertext) => decryptSecret(ciphertext, config.tokenEncryptionKey), {
    logger: { warn: (details, message) => app.log.warn(details, message) },
  });
  const backupScheduler = new BackupScheduler(createUnitOfWork(db), { directory: config.backupDirectory, keep: config.backupKeep, includeSecrets: config.backupIncludeSecrets }, {
    verifyArchive: verifyBackup,
    createArchive: async (outputPath) => {
      await createBackup({ outputPath, includeSecrets: config.backupIncludeSecrets });
      await verifyBackup(outputPath);
    },
    logger: { info: (details, message) => app.log.info(details, message), warn: (details, message) => app.log.warn(details, message) },
  });
  const alertReader = new AlertReader(createUnitOfWork(db), alertChannel, (ciphertext) => decryptSecret(ciphertext, config.tokenEncryptionKey), {
    logger: { warn: (details, message) => app.log.warn(details, message) },
  });
  let runReaper: ReturnType<typeof setInterval> | null = null;
  await app.register(cors, { origin: config.corsOrigins });
  await app.register(swagger, {
    openapi: {
      info: { title: "TaskForge API", description: "Project and task management API for humans and agents", version: "0.1.0" },
      components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: "/docs" });
  installAuth(app);
  if (options.startWebhookDispatcher ?? !process.env.TEST) {
    app.addHook("onReady", async () => webhookDispatcher.start());
    app.addHook("onClose", async () => webhookDispatcher.stop());
  }
  if (!process.env.TEST) {
    app.addHook("onReady", async () => alertDispatcher.start());
    app.addHook("onClose", async () => alertDispatcher.stop());
    app.addHook("onReady", async () => backupScheduler.start());
    app.addHook("onClose", async () => backupScheduler.stop());
    app.addHook("onReady", async () => alertReader.start());
    app.addHook("onClose", async () => alertReader.stop());
    app.addHook("onReady", async () => {
      runReaper = setInterval(() => {
        void expireAgentRuns().catch((error) => app.log.warn({ error }, "agent run expiry sweep failed"));
        void resumeWaitingAgentRuns().catch((error) => app.log.warn({ error }, "waiting agent run sweep failed"));
      }, 30_000);
    });
    app.addHook("onClose", async () => { if (runReaper) clearInterval(runReaper); runReaper = null; });
  }

  app.setErrorHandler((error, _request, reply) => {
    const applicationStatuses = { UNAUTHENTICATED: 401, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409, VALIDATION: 400, INTERNAL: 500 } as const;
    if (error instanceof ApplicationError || (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" && error.code in applicationStatuses)) {
      const code = (error as { code: keyof typeof applicationStatuses }).code;
      const message = typeof (error as { message?: unknown }).message === "string" ? (error as { message: string }).message : "Request failed";
      const issues = error instanceof ApplicationError ? error.issues : undefined;
      return reply.code(applicationStatuses[code]).send({ error: message, ...(issues ? { issues } : {}) });
    }
    if (error instanceof ZodError) {
      return reply.code(400).send({ error: "Validation failed", issues: error.issues });
    }
    if (error && typeof error === "object" && "statusCode" in error && typeof error.statusCode === "number" && error.statusCode < 500) {
      const message = "message" in error && typeof error.message === "string" ? error.message : "Request failed";
      return reply.code(error.statusCode).send({ error: message });
    }
    app.log.error(error);
    return reply.code(500).send({ error: "Internal server error" });
  });

  app.get("/health", { schema: { tags: ["System"], summary: "Health check" } }, async () => ({ status: "ok" }));
  await app.register(authRoutes, { prefix: "/api/auth" });
  await app.register(projectRoutes, { prefix: "/api/projects" });
  await app.register(taskRoutes, { prefix: "/api" });
  await app.register(userRoutes, { prefix: "/api/users" });
  await app.register(peopleRoutes, { prefix: "/api/people" });
  await app.register(notificationRoutes, { prefix: "/api/notifications" });
  await app.register(inboxRoutes, { prefix: "/api/inbox" });
  await app.register(alertRoutes, { prefix: "/api/alerts", channel: alertChannel });
  await app.register(searchRoutes, { prefix: "/api/search" });
  await app.register(contextRoutes, { prefix: "/api/context" });
  await app.register(phaseRoutes, { prefix: "/api" });
  await app.register(attachmentRoutes, { prefix: "/api" });
  await app.register(automationRoutes, { prefix: "/api" });
  await app.register(activityRoutes, { prefix: "/api/activity" });
  await app.register(dashboardRoutes, { prefix: "/api/dashboard" });
  await app.register(runRoutes, { prefix: "/api", forceCycleOptions: { allowedOrigins: config.webhookAllowedOrigins, ...options.forceCycleOptions } });
  await app.register(gateRoutes, { prefix: "/api" });
  await app.register(findingRoutes, { prefix: "/api" });
  await app.register(managementRoutes, { prefix: "/api" });
  await app.register(agentLogRoutes, { prefix: "/api" });
  await app.register(handoffRoutes, { prefix: "/api" });
  await app.register(deliveryMonitorRoutes, { prefix: "/api/delivery-monitor" });
  await app.register(planRoutes, { prefix: "/api" });
  await app.register(agentUsageRoutes, { prefix: "/api" });
  await app.register(artifactRoutes, { prefix: "/api" });
  await app.register(backupRoutes, { prefix: "/api/backup" });
  if (config.webRoot) {
    await app.register(fastifyStatic, {
      root: config.webRoot,
      decorateReply: false,
      cacheControl: false,
      // Vite puts a content hash in asset names, so only the page itself has to be revalidated.
      setHeaders: (reply, filePath) => reply.header("cache-control", filePath.startsWith(`${config.webRoot}/assets/`) ? "public, max-age=31536000, immutable" : "no-cache"),
    });
  }

  return app;
}
