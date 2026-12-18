type DurableStorageTransactionLike = {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
};
type DurableStorageLike = DurableStorageTransactionLike & {
  transaction<T>(closure: (txn: DurableStorageTransactionLike) => Promise<T>): Promise<T>;
};
type DurableObjectStateLike = { storage: DurableStorageLike };

type CacheEntry = {
  result: unknown;
  freshUntil: number;
  retainUntil: number;
};

type GuardRequest = {
  action: "get" | "claim" | "store" | "release";
  key?: string;
  result?: unknown;
  freshTtlMs?: number;
  retainTtlMs?: number;
  rateLimited?: boolean;
  resetProviderCooldown?: boolean;
};

const COOLDOWN_KEY = "provider:cooldown-until";
const COOLDOWN_FAILURES_KEY = "provider:cooldown-failures";
const LOCK_TTL_MS = 25_000;
const COOLDOWN_BASE_MS = 90_000;
const COOLDOWN_MAX_MS = 15 * 60 * 1000;

export class RailstarRateGuard {
  private state: DurableObjectStateLike;

  constructor(state: DurableObjectStateLike) {
    this.state = state;
  }

  async fetch(request: Request): Promise<Response> {
    let input: GuardRequest;
    try {
      input = await request.json() as GuardRequest;
    } catch {
      return Response.json({ error: "Invalid request" }, { status: 400 });
    }

    const key = typeof input.key === "string" ? input.key : "";
    if (!key || key.length > 512) {
      return Response.json({ error: "Invalid cache key" }, { status: 400 });
    }

    const now = Date.now();
    const cacheKey = `cache:${key}`;
    const lockKey = `lock:${key}`;

    if (input.action === "get") {
      const entry = await this.state.storage.get<CacheEntry>(cacheKey);
      if (entry && entry.retainUntil > now) {
        return Response.json({ entry, fresh: entry.freshUntil > now });
      }
      if (entry) await this.state.storage.delete(cacheKey);
      return Response.json({ entry: null, fresh: false });
    }

    if (input.action === "claim") {
      const outcome = await this.state.storage.transaction(async (txn) => {
        const [entry, cooldownUntil, lockUntil] = await Promise.all([
          txn.get<CacheEntry>(cacheKey),
          txn.get<number>(COOLDOWN_KEY),
          txn.get<number>(lockKey),
        ]);
        const usableEntry = entry && entry.retainUntil > now ? entry : null;
        if (cooldownUntil && cooldownUntil > now) {
          return { allowed: false, reason: "cooldown" as const, retryAfterMs: cooldownUntil - now, entry: usableEntry };
        }
        if (lockUntil && lockUntil > now) {
          return { allowed: false, reason: "inflight" as const, retryAfterMs: lockUntil - now, entry: usableEntry };
        }
        await txn.put(lockKey, now + LOCK_TTL_MS);
        return { allowed: true, entry: usableEntry };
      });
      return Response.json(outcome);
    }

    if (input.action === "store") {
      const freshTtlMs = Math.max(0, Math.min(Number(input.freshTtlMs) || 0, 7 * 24 * 60 * 60 * 1000));
      const retainTtlMs = Math.max(freshTtlMs, Math.min(Number(input.retainTtlMs) || freshTtlMs, 7 * 24 * 60 * 60 * 1000));
      await this.state.storage.transaction(async (txn) => {
        if (input.result !== undefined && retainTtlMs > 0) {
          await txn.put<CacheEntry>(cacheKey, {
            result: input.result,
            freshUntil: now + freshTtlMs,
            retainUntil: now + retainTtlMs,
          });
        }
        if (input.resetProviderCooldown) {
          await txn.delete(COOLDOWN_KEY);
          await txn.delete(COOLDOWN_FAILURES_KEY);
        }
        await txn.delete(lockKey);
      });
      return Response.json({ stored: true });
    }

    if (input.action === "release") {
      await this.state.storage.transaction(async (txn) => {
        await txn.delete(lockKey);
        if (input.rateLimited) {
          const failures = (await txn.get<number>(COOLDOWN_FAILURES_KEY)) ?? 0;
          const nextFailures = Math.min(failures + 1, 10);
          const cooldownMs = Math.min(COOLDOWN_BASE_MS * (2 ** (nextFailures - 1)), COOLDOWN_MAX_MS);
          await txn.put(COOLDOWN_FAILURES_KEY, nextFailures);
          await txn.put(COOLDOWN_KEY, now + cooldownMs);
        }
      });
      return Response.json({ released: true });
    }

    return Response.json({ error: "Unknown action" }, { status: 400 });
  }
}
