import { Controller, HttpException, type OnModuleDestroy, Req, Sse, UseGuards, type MessageEvent } from "@nestjs/common";
import { Observable, ReplaySubject, auditTime, catchError, exhaustMap, filter, merge, of, takeUntil, timer } from "rxjs";
import { AssistantEventListener } from "../assistant/assistant-event-listener";
import { AuthGuard } from "../auth/auth.guard";
import { AuthService } from "../auth/auth.service";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";

const heartbeatMs = 15_000;

@Controller("api/workspace")
@UseGuards(AuthGuard)
export class WorkspaceEventsController implements OnModuleDestroy {
  private readonly streams = new Map<string, number>();
  private active = 0;
  private readonly closed = new ReplaySubject<void>(1);

  constructor(private readonly events: AssistantEventListener, private readonly auth: AuthService,
    private readonly limits: RateLimitService) {}

  onModuleDestroy() {
    this.closed.next();
    this.closed.complete();
  }

  @Sse("events")
  stream(@Req() request: PrincipalRequest): Observable<MessageEvent> {
    const { userId, sessionId } = request.auth;
    this.limits.check("workspace-stream:" + userId, 60, 60_000);
    if (this.active >= 512 || (this.streams.get(userId) ?? 0) >= 12) {
      throw new HttpException("Too many open workspace streams", 429);
    }

    const pending = new Set<string>();
    const wake = new Observable<void>(subscriber => {
      ++this.active;
      this.streams.set(userId, (this.streams.get(userId) ?? 0) + 1);
      const unsubscribe = this.events.subscribeWorkspace(userId, scope => {
        pending.add(scope ?? "all");
        subscriber.next();
      });
      return () => {
        unsubscribe();
        --this.active;
        const remaining = (this.streams.get(userId) ?? 1) - 1;
        if (remaining) this.streams.set(userId, remaining);
        else this.streams.delete(userId);
      };
    });
    const reauthenticate = async () => {
      const principal = await this.auth.resolve(request.headers.authorization);
      if (principal.userId !== userId || principal.sessionId !== sessionId) throw new Error("Workspace session changed");
    };
    const changes = wake.pipe(auditTime(100), exhaustMap(async () => {
      await reauthenticate();
      const scopes = pending.has("all") ? ["all"] : [...pending];
      pending.clear();
      return { type: "workspace", data: { scopes } } satisfies MessageEvent;
    }), filter(event => event.data.scopes.length > 0));
    const heartbeat = timer(heartbeatMs, heartbeatMs).pipe(exhaustMap(async () => {
      await reauthenticate();
      return { type: "heartbeat", data: {} } satisfies MessageEvent;
    }));
    // Subscribe before the initial snapshot signal. On reconnect the client
    // revalidates its resources instead of relying on replay of notifications.
    return merge(changes, of<MessageEvent>({ type: "workspace", data: { scopes: ["all"] } }), heartbeat).pipe(
      catchError(() => of<MessageEvent>({ type: "session-ended", data: {} })),
      takeUntil(this.closed),
    );
  }
}
