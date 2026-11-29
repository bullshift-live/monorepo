import { HttpException, Injectable } from "@nestjs/common";

type Bucket = { count: number; until: number; windowMs: number };

@Injectable()
export class RateLimitService {
  private readonly buckets = new Map<string, Bucket>();
  // Within a fixed-duration window insertion order is also expiration order.
  private readonly windows = new Map<number, Map<string, Bucket>>();

  check(key: string, limit: number, windowMs: number) {
    const now = Date.now();
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.until <= now) {
      if (bucket) this.remove(key, bucket);
      // Reclaim one expired entry per configured window on admission. Hot keys
      // (including audio frames) never traverse other users' buckets.
      for (const group of this.windows.values()) {
        const first = group.entries().next().value;
        if (first && first[1].until <= now) this.remove(first[0], first[1]);
      }
      if (this.buckets.size >= 10000) throw new HttpException("Too many requests", 429);
      const group = this.windows.get(windowMs) ?? new Map<string, Bucket>();
      bucket = { count: 0, until: now + windowMs, windowMs };
      group.set(key, bucket);
      this.windows.set(windowMs, group);
      this.buckets.set(key, bucket);
    }
    if (++bucket.count > limit) throw new HttpException("Too many requests. Try again later.", 429);
  }

  private remove(key: string, bucket: Bucket) {
    const group = this.windows.get(bucket.windowMs)!;
    group.delete(key);
    if (!group.size) this.windows.delete(bucket.windowMs);
    this.buckets.delete(key);
  }
}
