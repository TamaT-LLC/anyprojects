import type { EngineId } from "@anyprojects/contracts";

export const DEFAULT_SPAWN_STAGGER_MIN_MS = 250;
export const DEFAULT_SPAWN_STAGGER_MAX_MS = 500;

export interface EngineSpawnStaggerOptions {
  /** Minimum delay in ms between consecutive spawns of the same engine (default: 250). */
  readonly minSpacingMs?: number;
  /** Maximum delay in ms between consecutive spawns of the same engine (default: 500). */
  readonly maxSpacingMs?: number;
  /** Clock provider for deterministic testing (default: Date.now). */
  readonly now?: () => number;
  /** Sleep provider for deterministic testing (default: setTimeout-based sleep). */
  readonly sleep?: (ms: number) => Promise<void>;
  /** RNG returning [0, 1) for jitter between minSpacingMs and maxSpacingMs (default: Math.random). */
  readonly random?: () => number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Engine-scoped spawn stagger guard (docs/03 §1.2).
 *
 * Spaces concurrent subprocess launches for the same engine by 250-500ms so parallel
 * workers do not race on OAuth refresh-token rotation, while allowing independent
 * engines to launch concurrently without blocking one another.
 */
export class EngineSpawnStagger {
  private readonly minSpacingMs: number;
  private readonly maxSpacingMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private readonly nextAllowedAt = new Map<EngineId, number>();

  public constructor(options?: EngineSpawnStaggerOptions) {
    const rawMin = options?.minSpacingMs ?? DEFAULT_SPAWN_STAGGER_MIN_MS;
    const minSpacingMs = Math.max(0, Math.floor(rawMin));
    const rawMax =
      options?.maxSpacingMs !== undefined
        ? Math.floor(options.maxSpacingMs)
        : Math.max(minSpacingMs, DEFAULT_SPAWN_STAGGER_MAX_MS);

    this.minSpacingMs = minSpacingMs;
    this.maxSpacingMs = Math.max(minSpacingMs, rawMax);
    this.now = options?.now ?? (() => Date.now());
    this.sleep = options?.sleep ?? defaultSleep;
    this.random = options?.random ?? (() => Math.random());
  }

  /**
   * Reserves the next spawn slot for `engine`, sleeping if another spawn for the same
   * engine was recently reserved. Returns the delay waited in milliseconds.
   */
  public async waitTurn(engine: EngineId): Promise<number> {
    const nowMs = this.now();
    const prevAllowedAt = this.nextAllowedAt.get(engine) ?? nowMs;
    const scheduledAt = Math.max(nowMs, prevAllowedAt);
    const waitMs = Math.max(0, scheduledAt - nowMs);
    const spacingMs = this.computeSpacingMs();

    // Update reservation synchronously before awaiting so concurrent callers queue cleanly.
    this.nextAllowedAt.set(engine, scheduledAt + spacingMs);

    if (waitMs > 0) {
      await this.sleep(waitMs);
    }
    return waitMs;
  }

  /**
   * Convenience wrapper that waits for `engine`'s staggered spawn slot and executes `fn`.
   */
  public async run<T>(engine: EngineId, fn: () => Promise<T> | T): Promise<T> {
    await this.waitTurn(engine);
    return await fn();
  }

  /**
   * Clears stored scheduling timestamps for a specific engine or all engines.
   */
  public reset(engine?: EngineId): void {
    if (engine !== undefined) {
      this.nextAllowedAt.delete(engine);
      return;
    }
    this.nextAllowedAt.clear();
  }

  private computeSpacingMs(): number {
    if (this.maxSpacingMs <= this.minSpacingMs) {
      return this.minSpacingMs;
    }
    const clampedRandom = Math.min(0.999999, Math.max(0, this.random()));
    const span = this.maxSpacingMs - this.minSpacingMs;
    return this.minSpacingMs + Math.round(clampedRandom * span);
  }
}
