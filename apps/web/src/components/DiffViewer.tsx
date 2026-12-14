import type {
  DiffFileEntry,
  DiffFileStatus,
  PullRequestInfo,
  Thread,
  ThreadConflictInfo,
  ThreadDiffPayload,
  ThreadWorktreeInfo,
} from "@anyprojects/contracts";
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js";
import {
  createPlainTokens,
  detectShikiLang,
  type HighlightedLines,
  type ParsedDiffLine,
  parseUnifiedPatch,
} from "../diff-parser.js";
import { getSharedShikiHighlightClient, type ShikiHighlightClient } from "../shiki-client.js";
import { ConflictBadge, collectConflictFiles } from "./EngineBadge.js";

export interface PullRequestDraftState {
  readonly title: string;
  readonly body: string;
  readonly baseBranch: string;
  readonly draft: boolean;
}

export function buildPullRequestDraftKey(projectId: string, threadId: string): string {
  return `${projectId}:${threadId}`;
}

export function shouldClearPrDraftOnAck(
  current: PullRequestDraftState | undefined,
  submitted: PullRequestDraftState,
): boolean {
  if (!current) {
    return false;
  }
  return (
    current.title === submitted.title &&
    current.body === submitted.body &&
    current.baseBranch === submitted.baseBranch &&
    current.draft === submitted.draft
  );
}

export function isPrDraftDirty(
  draft: PullRequestDraftState | undefined,
  defaultBaseBranch: string,
): boolean {
  if (!draft) {
    return false;
  }
  const baseTrimmed = draft.baseBranch.trim();
  const baseChanged = baseTrimmed.length > 0 && baseTrimmed !== defaultBaseBranch;
  return (
    draft.title.trim().length > 0 ||
    draft.body.trim().length > 0 ||
    baseChanged ||
    draft.draft === true
  );
}

export interface CreatePullRequestFormInput {
  readonly title: string;
  readonly body: string;
  readonly baseBranch?: string;
  readonly draft: boolean;
  readonly targetProjectId?: string;
  readonly targetThreadId?: string;
}

export interface DiffViewerProps {
  readonly projectId?: string | undefined;
  readonly projectName?: string | undefined;
  readonly thread: Thread | undefined;
  readonly worktree: ThreadWorktreeInfo | undefined;
  readonly diff: ThreadDiffPayload | undefined;
  readonly diffLoading: boolean;
  readonly diffError: string | null | undefined;
  readonly conflicts: readonly ThreadConflictInfo[];
  readonly threads: Readonly<Record<string, Thread>>;
  readonly prs: readonly PullRequestInfo[];
  readonly defaultBaseBranch: string;
  readonly isConnected: boolean;
  readonly isCreatingPr: boolean;
  readonly canCreatePr?: boolean;
  readonly writableCheckout?: boolean;
  readonly prDraft?: PullRequestDraftState | undefined;
  readonly onPrDraftChange?:
    | ((key: string, next: PullRequestDraftState | null) => void)
    | undefined;
  readonly onRequestDiff: () => void;
  readonly onCreatePullRequest: (input: CreatePullRequestFormInput) => void;
  readonly highlightClient?: ShikiHighlightClient;
}

export function statusBadgeStyle(status: DiffFileStatus): { label: string; cls: string } {
  switch (status) {
    case "added":
      return {
        label: "A",
        cls: "border-emerald-500/40 bg-emerald-500/15 text-emerald-300",
      };
    case "deleted":
      return {
        label: "D",
        cls: "border-rose-500/40 bg-rose-500/15 text-rose-300",
      };
    case "renamed":
      return {
        label: "R",
        cls: "border-sky-500/40 bg-sky-500/15 text-sky-300",
      };
    default:
      return {
        label: "M",
        cls: "border-amber-500/40 bg-amber-500/15 text-amber-300",
      };
  }
}

function sanitizeSafeHttpUrl(url: string): string | null {
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export function UnifiedFilePatch(props: {
  readonly file: DiffFileEntry;
  readonly highlightClient: ShikiHighlightClient;
}) {
  const parsedLines = createMemo<readonly ParsedDiffLine[]>(() =>
    props.file.binary ? [] : parseUnifiedPatch(props.file.patch),
  );

  const codeStrings = createMemo<readonly string[]>(() =>
    parsedLines().map((line) =>
      line.kind === "add" || line.kind === "del" || line.kind === "context" ? line.code : "",
    ),
  );

  const [highlighted, setHighlighted] = createSignal<HighlightedLines | null>(null);

  createEffect(() => {
    const filePath = props.file.path;
    const lines = codeStrings();
    const lang = detectShikiLang(filePath);

    // Immediately show plain tokens (locked 20px line-height) and upgrade colors asynchronously.
    setHighlighted(null);
    if (lines.length === 0 || lang === "text") {
      return;
    }

    let cancelled = false;
    onCleanup(() => {
      cancelled = true;
    });
    void props.highlightClient.highlightLines(lang, lines).then((tokens) => {
      if (!cancelled) {
        setHighlighted(tokens);
      }
    });
  });

  const resolvedTokens = createMemo<HighlightedLines>(
    () => highlighted() ?? createPlainTokens(codeStrings()),
  );

  return (
    <Show
      when={!props.file.binary}
      fallback={
        <div class="px-3 py-2 font-mono text-[11.5px] text-zinc-400">
          Binary file changed — patch preview omitted.
        </div>
      }
    >
      <Show
        when={parsedLines().length > 0}
        fallback={
          <div class="px-3 py-2 font-mono text-[11.5px] text-zinc-400">No text hunk content.</div>
        }
      >
        <section
          class="ap-patch ap-scroll overflow-auto bg-zinc-950/90 py-1"
          aria-label={`Changes in ${props.file.path}`}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: A two-axis scroll area needs focus for keyboard scrolling.
          tabindex="0"
        >
          <For each={parsedLines()}>
            {(line, idx) => {
              const rowClass = () => {
                switch (line.kind) {
                  case "add":
                    return "bg-emerald-500/12 text-emerald-100";
                  case "del":
                    return "bg-rose-500/12 text-rose-100";
                  case "hunk":
                    return "bg-sky-500/10 text-sky-300";
                  case "meta":
                    return "text-zinc-400";
                  default:
                    return "text-zinc-300";
                }
              };

              const marker = () => {
                switch (line.kind) {
                  case "add":
                    return "+";
                  case "del":
                    return "-";
                  case "context":
                    return " ";
                  default:
                    return "";
                }
              };

              const isCodeRow = () =>
                line.kind === "add" || line.kind === "del" || line.kind === "context";

              return (
                <div class={`ap-diff-line flex items-stretch px-2 ${rowClass()}`}>
                  <span class="w-8 shrink-0 select-none pr-1.5 text-right text-[10.5px] text-zinc-400">
                    {line.oldLineNumber ?? ""}
                  </span>
                  <span class="w-8 shrink-0 select-none pr-1.5 text-right text-[10.5px] text-zinc-400">
                    {line.newLineNumber ?? ""}
                  </span>
                  <Show
                    when={isCodeRow()}
                    fallback={<span class="flex-1 whitespace-pre">{line.raw}</span>}
                  >
                    <span
                      class={`w-3.5 shrink-0 select-none ${
                        line.kind === "add"
                          ? "text-emerald-400"
                          : line.kind === "del"
                            ? "text-rose-400"
                            : "text-zinc-400"
                      }`}
                    >
                      {marker()}
                    </span>
                    <span class="flex-1 whitespace-pre">
                      <For each={resolvedTokens()[idx()] ?? []}>
                        {(tok) => (
                          <span style={tok.color ? { color: tok.color } : undefined}>
                            {tok.content}
                          </span>
                        )}
                      </For>
                    </span>
                  </Show>
                </div>
              );
            }}
          </For>
        </section>
      </Show>
    </Show>
  );
}

export function DiffViewer(props: DiffViewerProps) {
  const highlightClient = () => props.highlightClient ?? getSharedShikiHighlightClient();

  const [selectedFilePath, setSelectedFilePath] = createSignal<string | null>(null);
  const [localPrDraftsByKey, setLocalPrDraftsByKey] = createSignal<
    Record<string, PullRequestDraftState>
  >({});

  const activeDraftKey = createMemo(() => {
    const pid = props.projectId ?? props.thread?.projectId ?? "";
    const tid = props.thread?.id ?? "";
    return buildPullRequestDraftKey(pid, tid);
  });

  const resolvedDefaultBase = () => props.worktree?.baseBranch || props.defaultBaseBranch || "main";

  const currentPrDraft = createMemo<PullRequestDraftState>(() => {
    const saved = props.onPrDraftChange ? props.prDraft : localPrDraftsByKey()[activeDraftKey()];
    if (saved) {
      return saved;
    }
    return {
      title: "",
      body: "",
      baseBranch: resolvedDefaultBase(),
      draft: false,
    };
  });

  const prTitle = () => currentPrDraft().title;
  const prBody = () => currentPrDraft().body;
  const prBaseBranch = () => currentPrDraft().baseBranch;
  const prDraft = () => currentPrDraft().draft;

  const updatePrDraft = (patch: Partial<PullRequestDraftState> | null) => {
    const key = activeDraftKey();
    const nextValue = patch === null ? null : { ...currentPrDraft(), ...patch };
    if (props.onPrDraftChange) {
      props.onPrDraftChange(key, nextValue);
      return;
    }
    setLocalPrDraftsByKey((prev) => {
      if (nextValue === null) {
        if (!(key in prev)) {
          return prev;
        }
        const copy = { ...prev };
        delete copy[key];
        return copy;
      }
      return { ...prev, [key]: nextValue };
    });
  };

  const files = createMemo(() => props.diff?.files ?? []);
  const confirmedEmpty = () =>
    !props.diffLoading &&
    !props.diffError &&
    props.diff?.truncated === false &&
    files().length === 0;

  const totals = createMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const file of files()) {
      additions += file.additions;
      deletions += file.deletions;
    }
    return { additions, deletions };
  });

  createEffect(on(activeDraftKey, () => setSelectedFilePath(null)));
  const outcome = () =>
    props.thread?.finishSummary?.trim() || props.thread?.latestCheckpointSummary?.trim();

  const conflictingFiles = createMemo(() => collectConflictFiles(props.conflicts));
  const conflictThreadIds = createMemo(() => props.thread?.conflictThreadIds ?? []);
  const hasConflicts = createMemo(
    () => props.conflicts.length > 0 || conflictThreadIds().length > 0,
  );

  const handleSubmitPr = (ev: SubmitEvent) => {
    ev.preventDefault();
    const title = prTitle().trim();
    const thread = props.thread;
    if (
      !title ||
      !thread ||
      !props.isConnected ||
      props.canCreatePr === false ||
      props.writableCheckout === false ||
      props.isCreatingPr
    ) {
      return;
    }
    const targetProjectId = props.projectId ?? thread.projectId;
    props.onCreatePullRequest({
      title,
      body: prBody().trim(),
      ...(prBaseBranch().trim().length > 0 ? { baseBranch: prBaseBranch().trim() } : {}),
      draft: prDraft(),
      targetProjectId,
      targetThreadId: thread.id,
    });
    // When parent lifts draft state, clear only after confirmed ack so failed PR creation preserves the draft.
    if (!props.onPrDraftChange) {
      updatePrDraft(null);
    }
  };

  return (
    <section
      data-review-thread-id={props.thread?.id}
      aria-label="Diff and Pull Request"
      class="space-y-3.5"
    >
      <Show when={outcome() || props.thread?.finishNextSteps}>
        <section class="ap-review-summary" aria-label="Result summary">
          <Show when={outcome()}>
            {(summary) => (
              <>
                <h3>What changed</h3>
                <p>{summary()}</p>
              </>
            )}
          </Show>
          <Show when={props.thread?.finishNextSteps}>
            {(steps) => (
              <>
                <h3>Next step</h3>
                <p>{steps()}</p>
              </>
            )}
          </Show>
        </section>
      </Show>

      {/* Conflict Warning Banner */}
      <Show when={hasConflicts()}>
        <div
          role="status"
          class="rounded-xl border border-rose-500/40 bg-rose-950/35 p-3 space-y-1.5"
        >
          <h3 class="text-sm font-semibold text-rose-200">Resolve conflicts before merging</h3>
          <p class="text-[13px] leading-relaxed text-rose-100/90">
            Another thread changed the same files. Review them before opening a pull request.
          </p>
          <Show when={!conflictingFiles().length}>
            <ConflictBadge
              conflictThreadIds={conflictThreadIds()}
              conflictDetails={props.conflicts}
              threads={props.threads}
              compact
            />
          </Show>
          <Show when={conflictingFiles().length > 0}>
            <div class="flex flex-wrap gap-1 pt-0.5">
              <For each={conflictingFiles()}>
                {(filePath) => (
                  <span class="rounded border border-rose-500/30 bg-rose-950/60 px-1.5 py-0.5 font-mono text-[10.5px] text-rose-200">
                    {filePath}
                  </span>
                )}
              </For>
            </div>
          </Show>
        </div>
      </Show>

      {/* Diff Controls & Worktree Summary */}
      <div class="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3 space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <div class="min-w-0">
            <div class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
              Branch
            </div>
            <div class="mt-0.5 truncate font-mono text-[11px] text-zinc-300">
              {props.worktree?.branchName ??
                (props.diff?.headRef ? "Latest saved changes" : "No branch attached")}
            </div>
          </div>
          <button
            type="button"
            aria-label="Refresh Diff"
            disabled={!props.isConnected || !props.thread || props.diffLoading}
            onClick={props.onRequestDiff}
            class="shrink-0 rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition-colors hover:bg-zinc-700 disabled:opacity-50"
          >
            {props.diffLoading ? "Loading…" : "Refresh"}
          </button>
        </div>

        <Show when={props.diff}>
          {(diff) => (
            <div class="flex items-center justify-between border-t border-zinc-800/80 pt-2 font-mono text-[11px]">
              <span class="text-zinc-400">
                {diff().files.length} {diff().files.length === 1 ? "file" : "files"}
              </span>
              <div class="flex items-center gap-2">
                <span class="text-emerald-400">+{totals().additions}</span>
                <span class="text-rose-400">-{totals().deletions}</span>
              </div>
            </div>
          )}
        </Show>

        <Show when={props.diff?.truncated}>
          <div class="rounded border border-amber-500/30 bg-amber-950/30 px-2 py-1 text-[11px] text-amber-200">
            Diff output truncated for size safety. Inspect full diff locally if needed.
          </div>
        </Show>
      </div>

      {/* Changed Files List */}
      <Show
        when={files().length > 0}
        fallback={
          <div class="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/30 px-3.5 py-5 text-center text-[12px] text-zinc-500">
            {props.diffLoading
              ? "Looking for changes…"
              : confirmedEmpty()
                ? "No changed files in this thread"
                : props.diff?.truncated && !props.diffError
                  ? "The diff was truncated before any files could be shown."
                  : "Refresh to check for changes."}
          </div>
        }
      >
        <div class="space-y-1.5">
          <div class="px-0.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            Select a file to see its changes
          </div>
          <div class="space-y-1">
            <For each={files()}>
              {(file) => {
                const badge = () => statusBadgeStyle(file.status);
                const selected = () => selectedFilePath() === file.path;
                return (
                  <div>
                    <button
                      type="button"
                      data-review-file={file.path}
                      aria-expanded={selected()}
                      title={file.path}
                      onClick={() => setSelectedFilePath(selected() ? null : file.path)}
                      class={`flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors ${
                        selected()
                          ? "border-sky-500/50 bg-zinc-800/90 text-zinc-100"
                          : "border-zinc-800/80 bg-zinc-900/40 text-zinc-300 hover:bg-zinc-900"
                      }`}
                    >
                      <div class="flex min-w-0 items-center gap-2">
                        <span
                          class={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border font-mono text-[10px] font-bold ${badge().cls}`}
                        >
                          {badge().label}
                        </span>
                        <span class="truncate font-mono text-[11px]">
                          {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
                        </span>
                      </div>
                      <div class="flex shrink-0 items-center gap-1.5 font-mono text-[10.5px]">
                        <Show when={!file.binary} fallback={<span class="text-zinc-500">bin</span>}>
                          <span class="text-emerald-400">+{file.additions}</span>
                          <span class="text-rose-400">-{file.deletions}</span>
                        </Show>
                      </div>
                    </button>
                    <Show when={selected()}>
                      <div class="overflow-hidden rounded-b-lg border border-zinc-800 bg-zinc-950">
                        <UnifiedFilePatch file={file} highlightClient={highlightClient()} />
                      </div>
                    </Show>
                  </div>
                );
              }}
            </For>
          </div>
        </div>
      </Show>

      {/* Create Pull Request Panel */}
      <div class="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3 space-y-2.5">
        <div class="flex items-center justify-between">
          <span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            Pull Request
          </span>
          <Show when={props.prs.length > 0}>
            <span class="rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] text-emerald-300">
              {props.prs.length} created
            </span>
          </Show>
        </div>

        <Show when={props.prs.length > 0}>
          <div class="space-y-1.5">
            <For each={props.prs}>
              {(pr) => {
                const safeHref = () => sanitizeSafeHttpUrl(pr.prUrl);
                return (
                  <div class="rounded-lg border border-emerald-500/30 bg-emerald-950/20 px-2.5 py-2 space-y-1">
                    <div class="truncate text-[11.5px] font-medium text-zinc-100">{pr.title}</div>
                    <div class="flex items-center justify-between gap-2 font-mono text-[10.5px]">
                      <span class="truncate text-zinc-400">{pr.branchName}</span>
                      <Show
                        when={safeHref()}
                        fallback={<span class="truncate text-zinc-500">{pr.prUrl}</span>}
                      >
                        {(href) => (
                          <a
                            href={href()}
                            target="_blank"
                            rel="noopener noreferrer"
                            class="shrink-0 text-sky-400 underline decoration-sky-400/50 underline-offset-2 hover:text-sky-300"
                          >
                            Open PR ↗
                          </a>
                        )}
                      </Show>
                    </div>
                  </div>
                );
              }}
            </For>
          </div>
        </Show>

        <Show
          when={props.canCreatePr !== false && props.writableCheckout !== false}
          fallback={
            <p class="text-sm text-zinc-400">
              {props.writableCheckout === false
                ? "Choose a Worker with a writable checkout to prepare a pull request."
                : "Pull requests require full access."}
            </p>
          }
        >
          <details
            data-pr-form="true"
            open={Boolean(props.prDraft || localPrDraftsByKey()[activeDraftKey()])}
          >
            <summary class="ap-pr-summary">Prepare a pull request</summary>
            <form onSubmit={handleSubmitPr} class="space-y-2">
              <Show when={props.thread}>
                {(t) => (
                  <div class="flex items-center justify-between gap-2 text-[10.5px] text-zinc-400">
                    <span class="truncate font-mono">
                      {props.projectName ? `${props.projectName} / ` : ""}
                      {t().title}
                    </span>
                    <Show when={confirmedEmpty()}>
                      <span class="shrink-0 text-[10px] text-zinc-500">No local changes</span>
                    </Show>
                  </div>
                )}
              </Show>
              <input
                type="text"
                aria-label="PR Title"
                placeholder="Pull request title"
                value={prTitle()}
                onInput={(ev) => updatePrDraft({ title: ev.currentTarget.value })}
                disabled={!props.isConnected || !props.thread}
                class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-2.5 py-1.5 text-[12px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-sky-500 disabled:opacity-50"
                required
              />
              <textarea
                rows={2}
                aria-label="PR Body"
                placeholder="Describe changes (optional)…"
                value={prBody()}
                onInput={(ev) => updatePrDraft({ body: ev.currentTarget.value })}
                disabled={!props.isConnected || !props.thread}
                class="w-full resize-none rounded border border-zinc-700/80 bg-zinc-950 px-2.5 py-1.5 text-[11.5px] text-zinc-200 placeholder-zinc-500 outline-none focus:border-sky-500 disabled:opacity-50"
              />
              <div class="flex items-center gap-2">
                <input
                  type="text"
                  aria-label="Base Branch"
                  placeholder="Base branch (main)"
                  value={prBaseBranch()}
                  onInput={(ev) => updatePrDraft({ baseBranch: ev.currentTarget.value })}
                  disabled={!props.isConnected || !props.thread}
                  class="flex-1 rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-200 placeholder-zinc-500 outline-none focus:border-sky-500 disabled:opacity-50"
                />
                <label class="inline-flex items-center gap-1.5 text-[11px] text-zinc-300 select-none">
                  <input
                    type="checkbox"
                    aria-label="Draft PR"
                    checked={prDraft()}
                    onChange={(ev) => updatePrDraft({ draft: ev.currentTarget.checked })}
                    disabled={!props.isConnected || !props.thread}
                    class="rounded border-zinc-700 bg-zinc-950 accent-sky-500"
                  />
                  Draft
                </label>
              </div>
              <p class="text-xs text-zinc-400">
                This pushes the branch and opens a pull request on GitHub against{" "}
                <strong>{prBaseBranch() || resolvedDefaultBase()}</strong>.
              </p>
              <button
                type="submit"
                disabled={
                  !props.isConnected ||
                  !props.thread ||
                  props.isCreatingPr ||
                  prTitle().trim() === ""
                }
                class="w-full rounded-lg bg-sky-600 px-3 py-1.5 text-[12px] font-semibold text-white transition-colors hover:bg-sky-500 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
              >
                {props.isCreatingPr ? "Creating PR…" : "Create PR"}
              </button>
            </form>
          </details>
        </Show>
      </div>
    </section>
  );
}
