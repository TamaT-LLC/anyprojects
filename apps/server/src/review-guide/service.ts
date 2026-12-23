import { randomUUID } from "node:crypto";
import {
  type GenerateReviewGuide,
  isHidden,
  type ReviewGuideOutline,
  type ReviewGuideResult,
  type ReviewGuideRevision,
} from "@anyprojects/contracts";
import type { RepoSemaphorePool } from "../git/checkpoint.js";
import type { OrchestratorState } from "../orchestrator/state-machine.js";
import { CommandQueueError } from "../runtime/command-queue.js";
import {
  listFiles,
  localOutline,
  matchesRemote,
  patchFor,
  pinGuide,
  prIdentity,
  snapshot,
  type Target,
} from "./diff.js";
import { GuideFailure } from "./failure.js";
import { buildInput, validateGuide } from "./guide.js";
import type { GuideJob } from "./runner.js";
import type { ReviewGuideStore } from "./store.js";

interface Options {
  store: ReviewGuideStore;
  pool: RepoSemaphorePool;
  state: () => OrchestratorState;
  generate: (job: GuideJob) => Promise<string>;
  changed: (target: Target) => void;
}
interface Check {
  time: number;
  outline: ReviewGuideOutline | null;
  confirmed: boolean;
  pending?: Promise<void>;
}

export function sameRevision(a: ReviewGuideRevision, b: ReviewGuideRevision) {
  return (
    a.headSha === b.headSha && a.mergeBaseSha === b.mergeBaseSha && a.baseRefName === b.baseRefName
  );
}
function key(t: Target) {
  return JSON.stringify([t.projectId, t.repoId, t.repoSlug, t.number]);
}
function deny(): never {
  throw new CommandQueueError("INVALID_COMMAND", "Invalid review guide target");
}

export class ReviewGuideService {
  private readonly checks = new Map<string, Check>();
  private readonly running = new Map<
    string,
    { controller: AbortController; done: Promise<void> }
  >();
  private readonly listeners = new Set<() => void>();
  constructor(private readonly options: Options) {
    options.store.recover();
  }
  get activeCount() {
    return this.running.size;
  }
  onSettled(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  async interrupt() {
    const jobs = [...this.running.values()];
    for (const job of jobs) job.controller.abort();
    await Promise.all(jobs.map((job) => job.done));
  }

  target(projectId: string, repoId: string, prUrl: string, threadId?: string): Target {
    const state = this.options.state();
    const project = state.projects[projectId];
    const repo = state.repositories[repoId];
    const identity = prIdentity(prUrl);
    if (
      !identity ||
      !project ||
      isHidden(project) ||
      !repo ||
      repo.projectId !== projectId ||
      repo.kind === "folder"
    )
      deny();
    const registered = (id: string) => {
      const thread = state.threads[id];
      return (
        thread?.projectId === projectId &&
        !isHidden(thread) &&
        state.prs[id]?.some(
          (pr) => pr.threadId === id && pr.repoId === repoId && pr.prUrl === prUrl,
        )
      );
    };
    if (threadId ? !registered(threadId) : !Object.keys(state.prs).some(registered)) deny();
    return { projectId, repoId, prUrl, ...identity, root: repo.rootPath };
  }

  async start(command: GenerateReviewGuide, admit: () => void) {
    const { projectId, repoId, threadId, prUrl } = command;
    const t = this.target(projectId, repoId, prUrl, threadId);
    if (!(await matchesRemote(t, AbortSignal.timeout(10000)).catch(() => false))) deny();
    // remote 確認中に drain、切断、または登録解除された場合は受理しない。
    admit();
    if (this.target(projectId, repoId, prUrl, threadId).root !== t.root) deny();
    const id = randomUUID();
    const k = key(t);
    if (this.running.has(k) || !this.options.store.begin(t, id))
      throw new CommandQueueError("ALREADY_RUNNING", "Review guide generation already in progress");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new GuideFailure("timeout")), 600000);
    const done = this.execute(t, id, command, controller.signal).finally(() => {
      clearTimeout(timer);
      this.running.delete(k);
      this.options.changed(t);
      for (const listener of this.listeners) listener();
    });
    this.running.set(k, { controller, done });
    this.options.changed(t);
  }

  private async execute(t: Target, id: string, command: GenerateReviewGuide, signal: AbortSignal) {
    const { pool, store } = this.options;
    let stage: "diff_unavailable" | "engine_error" = "diff_unavailable";
    const prior = this.checks.get(key(t));
    const check: Check = {
      time: Date.now(),
      outline: prior?.outline ?? null,
      confirmed: false,
    };
    this.checks.set(key(t), check);
    try {
      // 既に始まった鮮度照合が生成用 ref を後から上書きしないようにする。
      if (prior?.pending) {
        await Promise.race([
          prior.pending,
          new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          ),
        ]);
        signal.throwIfAborted();
        check.outline = prior.outline;
      }
      const source = await snapshot(t, pool, signal);
      check.outline = source.outline;
      check.confirmed = true;
      check.time = Date.now();
      signal.throwIfAborted();
      const input = await buildInput(
        source,
        command.locale,
        async (file) => (await patchFor(t, source.outline, file, 32768, signal)).patch,
        signal,
      );
      signal.throwIfAborted();
      stage = "engine_error";
      const output = await this.options.generate({
        attemptId: id,
        repoPath: t.root,
        prompt: input.prompt,
        signal,
        ...(command.model ? { model: command.model } : {}),
      });
      signal.throwIfAborted();
      const guide = validateGuide(output, input);
      stage = "diff_unavailable";
      await pinGuide(t, pool, source.outline, signal);
      signal.throwIfAborted();
      store.success(t, id, source.outline, guide);
    } catch (error) {
      const failure = signal.aborted ? signal.reason : error;
      try {
        store.failure(
          t,
          id,
          failure instanceof GuideFailure ? failure.code : signal.aborted ? null : stage,
        );
      } catch {
        // 終了時に DB が閉じていても drain を妨げない。残った generating は起動時に復旧する。
      }
    }
  }

  async read(t: Target, refresh: boolean): Promise<ReviewGuideResult> {
    const k = key(t);
    let check = this.checks.get(k);
    if (
      refresh &&
      !this.running.has(k) &&
      !check?.pending &&
      (!check || Date.now() - check.time >= 60000)
    ) {
      const next: Check = { time: Date.now(), outline: check?.outline ?? null, confirmed: false };
      this.checks.set(k, next);
      next.pending = snapshot(t, this.options.pool, AbortSignal.timeout(60000), true)
        .then((source) => {
          next.outline = source.outline;
          next.confirmed = true;
        })
        .catch(() => {
          next.confirmed = false;
        })
        .finally(() => {
          next.time = Date.now();
          delete next.pending;
        });
      check = next;
    }
    if (refresh) await check?.pending;
    const state = this.options.store.read(t);
    check = this.checks.get(k);
    const guide = state.guide;
    const outline =
      check?.outline ?? (await localOutline(t, AbortSignal.timeout(15000)).catch(() => null));
    const known = check?.confirmed && Date.now() - check.time < 60000;
    return {
      ...state,
      outline,
      freshness:
        known && guide && outline
          ? sameRevision(guide, outline)
            ? "current"
            : "stale"
          : "unknown",
    };
  }

  async file(t: Target, path: string) {
    const guide = this.options.store.read(t).guide;
    if (!guide) return null;
    const { headSha, baseSha, mergeBaseSha, baseRefName } = guide;
    const rev = { headSha, baseSha, mergeBaseSha, baseRefName };
    const signal = AbortSignal.timeout(30000);
    const file = (await listFiles(t, rev, signal)).find((file) => file.path === path);
    if (!file) return null;
    const patch = await patchFor(t, rev, file, 1024 * 1024, signal);
    return { ...rev, ...patch };
  }
}
