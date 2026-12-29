const DEFAULT_PROMPT_TIMEOUT_MS = 20 * 60_000;

const DEEP_THINKING_PROMPT_TIMEOUT_MS = 45 * 60_000;

export function resolveDefaultPromptTimeoutMs(effort: string | null | undefined): number {
  switch (effort?.trim().toLowerCase()) {
    case "high":
    case "xhigh":
    case "max":
      return DEEP_THINKING_PROMPT_TIMEOUT_MS;
    default:
      return DEFAULT_PROMPT_TIMEOUT_MS;
  }
}

export class PausableBudgetTimer {
  private readonly stallBudgetMs: number;
  private remainingMs: number;
  private hardRemainingMs: number;
  private startedAt: number | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private hardTimer: ReturnType<typeof setTimeout> | null = null;
  private paused = false;
  private firedOrDisposed = false;

  constructor(
    budgetMs: number,
    private readonly now: () => number,
    private readonly onExpire: (reason: "idle_90s" | "hard_cap_240s") => void,
    hardCapMs?: number,
  ) {
    this.stallBudgetMs = budgetMs;
    this.remainingMs = budgetMs;
    this.hardRemainingMs = hardCapMs ?? Math.max(budgetMs * 3, budgetMs);
    this.arm();
  }

  recordActivity(): void {
    if (this.firedOrDisposed || this.paused) {
      return;
    }
    if (this.startedAt !== null) {
      const elapsed = Math.max(0, this.now() - this.startedAt);
      this.hardRemainingMs = Math.max(1, this.hardRemainingMs - elapsed);
    }
    this.remainingMs = this.stallBudgetMs;
    this.arm();
  }

  pause(): void {
    if (this.firedOrDisposed || this.paused) {
      return;
    }
    this.paused = true;
    if (this.startedAt !== null) {
      const elapsed = Math.max(0, this.now() - this.startedAt);
      this.remainingMs = Math.max(1, this.remainingMs - elapsed);
      this.hardRemainingMs = Math.max(1, this.hardRemainingMs - elapsed);
    }
    this.clearTimer();
  }

  resume(): void {
    if (this.firedOrDisposed || !this.paused) {
      return;
    }
    this.paused = false;
    this.arm();
  }

  dispose(): void {
    this.firedOrDisposed = true;
    this.clearTimer();
  }

  private arm(): void {
    this.clearTimer();
    this.startedAt = this.now();
    this.timer = setTimeout(() => {
      if (this.firedOrDisposed || this.paused) {
        return;
      }
      this.firedOrDisposed = true;
      this.clearTimer();
      this.onExpire("idle_90s");
    }, this.remainingMs);
    this.timer.unref();
    if (this.hardRemainingMs > 0) {
      this.hardTimer = setTimeout(() => {
        if (this.firedOrDisposed || this.paused) {
          return;
        }
        this.firedOrDisposed = true;
        this.clearTimer();
        this.onExpire("hard_cap_240s");
      }, this.hardRemainingMs);
      this.hardTimer.unref();
    }
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.hardTimer !== null) {
      clearTimeout(this.hardTimer);
      this.hardTimer = null;
    }
    this.startedAt = null;
  }
}

export class FolderTurnLocks {
  constructor(public onChange?: () => void) {}
  snapshot() {
    const queues = new Map<string, Set<string>>();
    for (const wait of this.waits) {
      // Promise.all の残りを待つ間、解放済みの所有世代には並ばない。
      if (this.owners.get(wait.key)?.done !== wait.done) continue;
      const queue = queues.get(wait.key) ?? new Set<string>();
      queue.add(wait.threadId);
      queues.set(wait.key, queue);
    }
    return new Map(
      [...this.owners].map(([key, { threadId }]) => [
        key,
        {
          holderThreadId: threadId,
          ownerThreadId: threadId,
          waitingThreadIds: [...(queues.get(key) ?? [])],
        },
      ]),
    );
  }

  private readonly owners = new Map<
    string,
    { threadId: string; turnId: string; done: Promise<void>; release: () => void; inUse: boolean }
  >();
  private readonly waits = new Set<{
    threadId: string;
    turnId: string;
    key: string;
    done: Promise<void>;
  }>();

  // ターン途中の追加要求では、ソート済みでも互いに取得済みのキーを待ち得る。
  private waitsFor(turnId: string, target: string, seen = new Set<string>()): boolean {
    if (turnId === target) return true;
    if (seen.has(turnId)) return false;
    seen.add(turnId);
    for (const wait of this.waits) {
      if (wait.turnId !== turnId) continue;
      const owner = this.owners.get(wait.key);
      if (owner?.done === wait.done && this.waitsFor(owner.turnId, target, seen)) return true;
    }
    return false;
  }

  ownsAll(turnId: string, keys: readonly string[]): boolean {
    return keys.every((key) => this.owners.get(key)?.turnId === turnId);
  }
  tryAcquireAll(turnId: string, keys: readonly string[], threadId = turnId): boolean {
    for (const key of keys) {
      const owner = this.owners.get(key);
      if (owner && owner.turnId !== turnId) return false;
    }
    const before = this.owners.size;
    for (const key of keys) if (!this.owners.has(key)) this.addOwner(turnId, key, threadId);
    if (this.owners.size !== before) this.onChange?.();
    return true;
  }
  tryAcquire(turnId: string, key: string, threadId = turnId) {
    return this.tryAcquireAll(turnId, [key], threadId);
  }
  private addOwner(turnId: string, key: string, threadId: string) {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.owners.set(key, { threadId, turnId, done: promise, release, inUse: false });
  }
  // 同じターンの複数の要求が同じキーを待つことがある。許可を渡した後は
  // 別の要求が再判定で失効しても、実行中の操作のロックをターン終了まで残す。
  markInUse(turnId: string, keys: readonly string[]) {
    for (const key of keys) {
      const owner = this.owners.get(key);
      if (owner?.turnId === turnId) owner.inUse = true;
    }
  }
  releaseUnusedKeys(turnId: string, keys: readonly string[]) {
    this.releaseKeys(
      turnId,
      keys.filter((key) => !this.owners.get(key)?.inUse),
    );
  }
  async acquire(
    turnId: string,
    keys: readonly string[],
    signal?: AbortSignal,
    phase: "permission" | "start" = "permission",
    threadId = turnId,
  ): Promise<boolean> {
    const ordered = [...new Set(keys)].sort();
    let abort!: () => void;
    const cancelled = new Promise<void>((resolve) => {
      abort = resolve;
    });
    signal?.addEventListener("abort", abort, { once: true });
    try {
      while (!signal?.aborted) {
        // 部分取得すると、起動待ちのターンまで先行ターンの書き込みを妨げてしまう。
        const missing = ordered.filter((key) => this.owners.get(key)?.turnId !== turnId);
        if (!missing.length || this.tryAcquireAll(turnId, missing, threadId)) {
          if (phase === "start") this.markInUse(turnId, ordered);
          return true;
        }
        const contended = missing.flatMap((key) => {
          const owner = this.owners.get(key);
          return owner ? [{ key, owner }] : [];
        });
        if (contended.some(({ owner }) => this.waitsFor(owner.turnId, turnId))) return false;
        const waits = contended.map(({ key, owner }) => ({
          threadId,
          turnId,
          key,
          done: owner.done,
        }));
        for (const wait of waits) this.waits.add(wait);
        this.onChange?.();
        try {
          await Promise.race([Promise.all(waits.map((wait) => wait.done)), cancelled]);
        } finally {
          for (const wait of waits) this.waits.delete(wait);
          this.onChange?.();
        }
      }
      return false;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
  // DB 確定前の仮取得も全件一括。競合時は確定後に待つ。
  claimForApproval(turnId: string, keys: readonly string[], threadId = turnId) {
    const missing = [...new Set(keys)].sort().filter((key) => !this.ownsAll(turnId, [key]));
    if (!this.tryAcquireAll(turnId, missing, threadId)) return () => undefined;
    return () => this.releaseUnusedKeys(turnId, missing);
  }
  releaseKeys(turnId: string, keys: readonly string[]): void {
    const before = this.owners.size;
    for (const key of keys) this.releaseKey(turnId, key);
    if (before !== this.owners.size) this.onChange?.();
  }
  private releaseKey(turnId: string, key: string) {
    const owner = this.owners.get(key);
    if (owner?.turnId === turnId) {
      this.owners.delete(key);
      owner.release();
    }
  }
  release(turnId: string) {
    this.releaseKeys(turnId, [...this.owners.keys()]);
  }
}
