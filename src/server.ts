import http from "node:http";
import { createApp } from "./app.ts";
import { env } from "./config/env.ts";
import { pool } from "./db/index.ts";
import {
  startArchivedProductPurgeJob,
  stopArchivedProductPurgeJob,
} from "./jobs/archived-product-purge.job.ts";
import { startSlaEscalationPoller, stopSlaEscalationPoller } from "./jobs/sla-escalation.job.ts";
import { startStoreReliabilityJob, stopStoreReliabilityJob } from "./jobs/store-reliability.job.ts";
import { initSocketServer } from "./realtime/socket.ts";
import { logger } from "./services/notification.service.ts";
import { verifyAccessToken } from "./services/token.service.ts";

const app = createApp();
const httpServer = http.createServer(app);

initSocketServer(httpServer, verifyAccessToken);
startSlaEscalationPoller(15_000);
startStoreReliabilityJob();
startArchivedProductPurgeJob();

httpServer.listen(env.PORT, () => {
  logger.info({ port: env.PORT, env: env.NODE_ENV }, "Otlob In API listening");
});

async function shutdown(signal: string) {
  logger.info({ signal }, "Shutting down gracefully");
  stopSlaEscalationPoller();
  stopStoreReliabilityJob();
  stopArchivedProductPurgeJob();
  httpServer.close(async () => {
    await pool.end();
    process.exit(0);
  });
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
