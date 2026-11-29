import {
  Controller, Get, HttpException, OnModuleDestroy, Req, Res, ServiceUnavailableException, UseGuards,
} from "@nestjs/common";
import { once } from "node:events";
import { AssistantEventListener } from "../assistant/assistant-event-listener";
import type { Response } from "express";
import { AuthGuard } from "../auth/auth.guard";
import { AuthService } from "../auth/auth.service";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";
import { AppConfigService } from "../config/app-config.service";
import { MeetingSuggestionsService } from "./meeting-suggestions.service";

const HEARTBEAT_MS = 15_000;

@Controller("api/meeting-suggestions")
@UseGuards(AuthGuard)
export class MeetingSuggestionsStreamController implements OnModuleDestroy {
  private readonly streams = new Map<AbortController, string>();
  private stopping = false;

  constructor(private readonly suggestions: MeetingSuggestionsService, private readonly auth: AuthService,
    private readonly limits: RateLimitService, private readonly config: AppConfigService,
    private readonly events: AssistantEventListener) {}

  onModuleDestroy() {
    this.stopping = true;
    for (const stream of this.streams.keys()) stream.abort();
  }

  @Get("stream")
  async stream(@Req() request: PrincipalRequest, @Res() response: Response) {
    if (this.stopping) throw new ServiceUnavailableException();
    const { userId, sessionId } = request.auth;
    this.limits.check(`suggestions-stream:${userId}`, 60, 60_000);
    if (this.streams.size >= 256 || Array.from(this.streams.values()).filter(owner => owner === userId).length >= 4) {
      throw new HttpException("Too many open suggestion streams", 429);
    }
    const controller = new AbortController();
    const { signal } = controller;
    this.streams.set(controller, userId);
    let dirty = true;
    let resume: (() => void) | undefined;
    // Subscribe before reading the snapshot so a concurrent commit cannot be lost.
    const unsubscribe = this.events.subscribeSuggestions(userId, () => {
      dirty = true;
      resume?.();
    });
    const disconnected = () => controller.abort();
    const close = () => {
      resume?.();
      if (response.writableNeedDrain) response.destroy();
      else if (!response.destroyed && !response.writableEnded) response.end();
    };
    response.once("close", disconnected);
    signal.addEventListener("abort", close, { once: true });
    let previous: string | undefined;
    let lastWrite = 0;
    const interval = this.config.meetingSuggestionsPollMs;
    let reconcileAt = Date.now() + interval * (0.5 + Math.random() / 2);
    try {
      while (!signal.aborted) {
        let frame: string | undefined;
        if (dirty || Date.now() >= reconcileAt) {
          dirty = false;
          if (Date.now() >= reconcileAt) reconcileAt = Date.now() + interval;
          const snapshot = await this.suggestions.list(userId);
          if (signal.aborted) break;
          const principal = await this.auth.resolve(request.headers.authorization);
          if (signal.aborted || principal.sessionId !== sessionId || principal.userId !== userId) break;
          if (dirty) continue; // Access or contents may have changed while the read was in flight.
          if (!response.headersSent) {
            response.set({
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-store, no-transform",
              "X-Accel-Buffering": "no",
              "X-Content-Type-Options": "nosniff",
            });
            response.flushHeaders();
          }
          const data = JSON.stringify(snapshot);
          if (data !== previous) {
            frame = `event: suggestions\ndata: ${data}\n\n`;
            previous = data;
          }
        }
        if (!frame && Date.now() - lastWrite >= HEARTBEAT_MS) frame = ": keep-alive\n\n";
        if (frame) {
          lastWrite = Date.now();
          if (!response.write(frame)) {
            await once(response, "drain", { signal: AbortSignal.any([signal, AbortSignal.timeout(HEARTBEAT_MS)]) });
          }
        }
        if (dirty || signal.aborted) continue;
        const next = Math.min(reconcileAt, lastWrite + HEARTBEAT_MS);
        await new Promise<void>(resolve => {
          const timer = setTimeout(done, Math.max(0, next - Date.now()));
          function done() {
            clearTimeout(timer);
            resume = undefined;
            resolve();
          }
          resume = done;
        });
      }
    } catch (error) {
      if (!response.headersSent && !signal.aborted) throw error;
    } finally {
      unsubscribe();
      response.off("close", disconnected);
      signal.removeEventListener("abort", close);
      this.streams.delete(controller);
      if (response.headersSent) close();
    }
  }
}
