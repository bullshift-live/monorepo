import {
  type CallHandler, type ExecutionContext, HttpException, Injectable, type NestInterceptor, RequestTimeoutException, ServiceUnavailableException,
} from "@nestjs/common";
import { defer, finalize } from "rxjs";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";

@Injectable()
export class KnowledgeDocumentSlots {
  private readonly accounts = new Map<string, number>();
  private active = 0;

  acquire(user: string): () => void {
    const current = this.accounts.get(user) ?? 0;
    if (current >= 2) throw new HttpException("Two document imports are already in progress for this account", 429);
    if (this.active >= 4) throw new ServiceUnavailableException("Document imports are busy. Try again shortly.");
    this.accounts.set(user, current + 1);
    this.active++;
    return () => {
      this.active--;
      const remaining = this.accounts.get(user)! - 1;
      if (remaining) this.accounts.set(user, remaining);
      else this.accounts.delete(user);
    };
  }
}

@Injectable()
export class KnowledgeUploadInterceptor implements NestInterceptor {
  constructor(private readonly limits: RateLimitService, private readonly slots: KnowledgeDocumentSlots) {}

  intercept(context: ExecutionContext, next: CallHandler) {
    const req = context.switchToHttp().getRequest<PrincipalRequest>();
    if (req.destroyed && !req.complete) throw new RequestTimeoutException("Upload disconnected");
    this.limits.check(`knowledge-import:${req.auth.userId}`, 15, 60_000);
    const releaseSlot = this.slots.acquire(req.auth.userId);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      req.off("aborted", release);
      releaseSlot();
    };
    // Bound the lifetime of a partially received body even when bytes keep trickling in.
    const timer = setTimeout(() => { if (!req.complete) req.destroy(); }, 120_000);
    timer.unref();
    req.once("aborted", release);
    return defer(() => next.handle()).pipe(finalize(release));
  }
}
