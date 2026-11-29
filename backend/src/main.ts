import "dotenv/config";
import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { randomUUID } from "node:crypto";
import { json } from "express";
import type { NextFunction, Request, Response } from "express";
import { runWithOperation } from "./common/operation-context";
import { AppModule } from "./app.module";
import { AppConfigService } from "./config/app-config.service";
import { RealtimeGateway } from "./realtime/realtime.gateway";

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    bodyParser: true,
  });
  app.use((_request: Request, response: Response, next: NextFunction) => {
    const operationId = randomUUID();
    response.setHeader("X-Request-ID", operationId);
    runWithOperation({ operationId }, next);
  });
  const config = app.get(AppConfigService);
  if (process.env.EVEN_HUB_ORIGIN_DIAGNOSTICS === "true") {
    // Include preflight requests: the browser may never send the sign-in POST.
    app.use((req: Request, _response: Response, next: NextFunction) => {
      if (["/api/auth/browser-handoff/claim", "/api/auth/google/start", "/api/me"].includes(req.path)) {
        const origin = req.headers.origin;
        const safeOrigin = !origin ? "(absent)" : origin === "null" ? "null"
          : /^[a-z][a-z0-9+.\-]*:\/\/[a-z0-9.:[\]_-]{1,255}$/i.test(origin) ? origin : "(unrecognized)";
        console.info("Even Hub origin", req.method, req.path, safeOrigin);
      }
      next();
    });
  }
  app.enableCors((req: Request, done) => {
    done(null, {
      origin: config.httpCorsOrigin(req.path),
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization", "X-Telegram-Session"],
      exposedHeaders: ["X-Request-ID"],
    });
  });
  app.use("/api/meetings/:meetingId/live-sessions/:sessionId/speaker-calibration", json({ limit: "4mb" }));
  app.useBodyParser("json", { limit: "384kb" });
  app.enableShutdownHooks();
  await app.listen(config.port, config.host);
  app.get(RealtimeGateway).attach(app.getHttpServer());
  console.log(`Voice proxy listening on http://localhost:${config.port}`);
}

void bootstrap();
