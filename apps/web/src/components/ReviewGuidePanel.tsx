import type {
  PullRequestInfo,
  ReviewGuideError,
  ReviewGuideFile,
  ReviewGuideRef,
  ReviewGuideResult,
  ReviewGuideRevision,
} from "@anyprojects/contracts";
import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  For,
  type JSX,
  on,
  onCleanup,
  Show,
} from "solid-js";
import { locale, type TranslationKey, t as tr } from "../i18n/index.js";
import { createReviewGuideResult } from "../store.js";
import type { WorkspaceWsClient } from "../ws-client.js";
import { Button } from "./ui/index.js";

export type ReviewGuides = WorkspaceWsClient["reviewGuides"];
type SavedGuide = NonNullable<ReviewGuideResult["guide"]>;

const failureText = {
  auth_required: "Sign in to Claude on the host and try again.",
  engine_unavailable: "The bundled Claude engine is missing. Install a complete AnyProjects build.",
  engine_version_unverified:
    "This engine or OS has not been verified. Use a supported macOS build with the bundled Claude engine.",
  diff_unavailable: "Could not read the PR diff. Check GitHub access and the repository remote.",
  invalid_output: "The response contained no usable review steps. Try again.",
  tool_attempted: "Generation stopped because the engine tried to use a tool.",
  timeout: "Generation timed out. Try again.",
  engine_error: "The engine failed. Check Claude on the host and try again.",
} satisfies Record<ReviewGuideError, TranslationKey>;
const kindText = {
  added: "Added",
  deleted: "Deleted",
  modified: "Modified",
  renamed: "Renamed",
  type_changed: "Type changed",
} satisfies Record<ReviewGuideFile["kind"], TranslationKey>;
const omissionText = {
  not_mentioned: "Not mentioned",
  not_sent: "Not sent to the engine",
  patch_unavailable: "Patch unavailable",
} as const;

function Revision(props: { value: ReviewGuideRevision }) {
  return (
    <dl class="ap-guide-revision">
      <For each={["baseRefName", "headSha", "baseSha", "mergeBaseSha"] as const}>
        {(key) => (
          <>
            <dt>{key}</dt>
            <dd>{props.value[key]}</dd>
          </>
        )}
      </For>
    </dl>
  );
}

function GuideList(props: { title: string; items: readonly string[] }) {
  return (
    <div>
      <h4>{props.title}</h4>
      <ul class="list-disc pl-4">
        <For each={props.items} fallback={<li>{tr("None")}</li>}>
          {(item) => <li>{item}</li>}
        </For>
      </ul>
    </div>
  );
}

interface PanelProps {
  readonly pr: PullRequestInfo;
  readonly projectId: string;
  readonly client: ReviewGuides;
  readonly connected: boolean;
  readonly canGenerate: boolean;
  readonly renderPatch: (path: string, patch: string, target: ReviewGuideRef) => JSX.Element;
}

function SavedContent(props: PanelProps & { guide: SavedGuide }) {
  const content = () => props.guide.content;
  const [selected, setSelected] = createSignal<ReviewGuideRef>();
  const [file, setFile] = createSignal<Awaited<ReturnType<ReviewGuides["file"]>>>();
  let sequence = 0;
  onCleanup(() => sequence++);

  async function toggle(ref: ReviewGuideRef) {
    const id = ++sequence;
    const next = selected() === ref ? undefined : ref;
    batch(() => {
      setFile(undefined);
      setSelected(next);
    });
    if (!next) return;
    const { repoId, prUrl } = props.pr;
    const patch = await props.client.file(repoId, prUrl, ref.path);
    if (id !== sequence) return;
    const guide = props.guide;
    // 再生成と競合して別世代のパッチが届いた場合、元の参照を適用しない。
    setFile(
      patch &&
        patch.headSha === guide.headSha &&
        patch.baseSha === guide.baseSha &&
        patch.mergeBaseSha === guide.mergeBaseSha &&
        patch.baseRefName === guide.baseRefName
        ? patch
        : null,
    );
  }

  return (
    <div class="space-y-3" data-guide-body={props.guide.attemptId}>
      <div>
        <h4>{tr("Purpose of the change")}</h4>
        <p>{content().purpose}</p>
      </div>
      <div>
        <h4>{tr("Suggested reading order")}</h4>
        <ol class="space-y-2">
          <For each={content().steps}>
            {(step, index) => (
              <li class="ap-guide-step">
                <strong>
                  {index() + 1}. {step.title}
                </strong>
                <p>{step.reason}</p>
                <For each={step.refs}>
                  {(ref) => (
                    <div class="mt-1">
                      <Button
                        size="sm"
                        type="button"
                        variant="ghost"
                        class="min-w-0 h-auto py-1.5 whitespace-normal text-left ap-guide-ref"
                        data-guide-file={ref.path}
                        aria-expanded={selected() === ref}
                        disabled={!props.connected}
                        onClick={() => void toggle(ref)}
                      >
                        <code>{ref.path}</code>
                        <span class="text-xs">{tr("PR diff at generation")}</span>
                      </Button>
                      <p>{ref.note}</p>
                      <Show when={selected() === ref}>
                        <div
                          class="mt-1 overflow-hidden rounded border border-(--border-strong)"
                          data-guide-patch={ref.path}
                        >
                          <Show
                            when={file()}
                            keyed
                            fallback={
                              <p role="status">
                                {file() === undefined
                                  ? tr("Loading…")
                                  : tr("The original diff is unavailable. Recheck the PR.")}
                              </p>
                            }
                          >
                            {(patch) => (
                              <>
                                <Show when={patch.truncated}>
                                  <p class="text-(--privileged-fg)">
                                    {tr("Only part of the patch is available.")}
                                  </p>
                                </Show>
                                {props.renderPatch(ref.path, patch.patch, ref)}
                              </>
                            )}
                          </Show>
                        </div>
                      </Show>
                    </div>
                  )}
                </For>
              </li>
            )}
          </For>
        </ol>
      </div>
      <GuideList title={tr("Decisions for reviewers")} items={content().humanDecisions} />
      <GuideList title={tr("Test focus")} items={content().testFocus} />
      <div>
        <h4>{tr("Files outside the steps")}</h4>
        <ul>
          <For each={content().unreferenced} fallback={<li>{tr("None")}</li>}>
            {(item) => (
              <li>
                <code>{item.path}</code> · {tr(omissionText[item.reason])}
              </li>
            )}
          </For>
        </ul>
      </div>
    </div>
  );
}

export function ReviewGuidePanel(props: PanelProps) {
  const { result, receive, invalidate } = createReviewGuideResult();
  const [subscription, setSubscription] = createSignal<ReturnType<ReviewGuides["subscribe"]>>();
  const [loading, setLoading] = createSignal(false);
  const [sending, setSending] = createSignal(false);
  const [sendFailed, setSendFailed] = createSignal(false);
  const [readFailed, setReadFailed] = createSignal(false);
  const attempt = () => result()?.attempt;
  const busy = () => sending() || attempt()?.status === "generating";
  const generationDisabled = () => !props.connected || loading() || !subscription()?.acceptsTurns();
  const guide = createMemo(() => result()?.guide, undefined, {
    equals: (a, b) => a?.attemptId === b?.attemptId,
  });
  const unsupported = () =>
    attempt()?.error === "engine_unavailable" || attempt()?.error === "engine_version_unverified";
  const outline = () => unsupported() && result()?.outline;
  const identity = () =>
    props.pr.prUrl.replace(/^https?:\/\//i, "").replace(/\/pull\/(\d+)$/, " #$1");
  let sequence = 0;

  async function load(refresh = false) {
    const id = ++sequence;
    setLoading(true);
    if (refresh) setSendFailed(false);
    let reply: ReviewGuideResult | null;
    try {
      reply = await props.client.read(props.pr.repoId, props.pr.prUrl, refresh);
    } catch {
      reply = null;
    }
    if (sequence !== id) return;
    batch(() => {
      // 変更通知が送信応答より先に届いた場合も、読み込み結果を優先する。
      setSending(false);
      if (reply) {
        if (
          reply.attempt?.status === "generating" ||
          (reply.guide && reply.guide.attemptId !== guide()?.attemptId)
        ) {
          setSendFailed(false);
        }
        receive(reply);
      } else {
        invalidate();
      }
      setReadFailed(!reply);
      setLoading(false);
    });
  }

  createEffect(
    on(
      () => props.connected,
      (connected) => {
        if (!connected) return;
        const { repoId, prUrl } = props.pr;
        const current = props.client.subscribe((event) => {
          if (
            event.projectId === props.projectId &&
            event.repoId === repoId &&
            event.prUrl === prUrl
          )
            void load();
        });
        setSubscription(current);
        void load();
        onCleanup(() => {
          sequence++;
          current.unsubscribe();
          setSubscription(undefined);
          invalidate();
          setLoading(false);
          setSending(false);
          setSendFailed(false);
        });
      },
    ),
  );

  async function generate() {
    if (busy() || generationDisabled() || !props.canGenerate || !props.projectId) return;
    setSending(true);
    setSendFailed(false);
    const { threadId, repoId, prUrl } = props.pr;
    const id = ++sequence;
    try {
      const ok = await props.client.generate({
        type: "GenerateReviewGuide",
        projectId: props.projectId,
        threadId,
        repoId,
        prUrl,
        locale: locale(),
      });
      if (sequence !== id) return;
      if (ok) void load();
      else setSendFailed(true);
    } catch {
      if (sequence === id) setSendFailed(true);
    } finally {
      if (sequence === id) setSending(false);
    }
  }

  return (
    <div class="ap-guide" data-review-guide={props.pr.prUrl}>
      <header>
        <h3>{identity()}</h3>
        <Show when={guide() ?? (!unsupported() && result()?.outline)}>
          {(revision) => <Revision value={revision()} />}
        </Show>
      </header>
      <div role="status" class="space-y-1">
        <Show when={!props.connected}>{tr("Reconnect to check this PR.")}</Show>
        <Show when={loading()}>{tr("Loading…")}</Show>
        <Show when={readFailed()}>{tr("Could not load this PR.")}</Show>
        <Show when={sendFailed()}>
          {tr("Could not start generation. Check access and try again.")}
        </Show>
        <Show when={busy()}>
          <p data-guide-status="generating">{tr("Generating review guide…")}</p>
        </Show>
        <Show when={!busy() && attempt()}>
          {(last) => (
            <div class="ap-guide-warning" data-guide-status={last().status}>
              <strong>
                {last().status === "interrupted"
                  ? tr("Generation was interrupted.")
                  : tr("Generation failed.")}
              </strong>
              <Show when={last().error}>{(error) => <p>{tr(failureText[error()])}</p>}</Show>
            </div>
          )}
        </Show>
        <Show when={guide()}>
          <Show
            when={result()?.freshness === "stale"}
            fallback={
              <Show
                when={props.connected && !readFailed() && result()?.freshness === "current"}
                fallback={
                  <p data-guide-freshness="unknown" class="ap-guide-warning">
                    {tr("Freshness unconfirmed. Recheck the PR before relying on these steps.")}
                  </p>
                }
              >
                <p data-guide-freshness="current" class="text-(--success-fg)">
                  {tr("Up to date")}
                </p>
              </Show>
            }
          >
            <p data-guide-freshness="stale" class="ap-guide-warning">
              {tr(
                "The PR changed after generation. These steps and diffs refer to an older revision.",
              )}
            </p>
          </Show>
        </Show>
      </div>
      <div class="flex flex-wrap gap-2">
        <Show
          when={props.canGenerate && props.projectId}
          fallback={<p>{tr("Read only. Generation requires full access.")}</p>}
        >
          <Show when={result() && !busy()}>
            <Button
              size="sm"
              type="button"
              variant="ghost"
              class="min-w-0 h-auto py-1.5 whitespace-normal text-left ap-guide-action"
              data-generate-guide=""
              disabled={generationDisabled()}
              onClick={() => void generate()}
            >
              {attempt() || sendFailed()
                ? tr("Retry")
                : guide()
                  ? tr("Regenerate")
                  : tr("Generate review guide")}
            </Button>
          </Show>
        </Show>
        <Show when={guide() || readFailed()}>
          <Button
            size="sm"
            type="button"
            data-refresh-guide=""
            variant="ghost"
            class="min-w-0 h-auto py-1.5 whitespace-normal text-left ap-guide-action"
            disabled={!props.connected || loading() || sending()}
            onClick={() => void load(true)}
          >
            {tr("Recheck PR")}
          </Button>
        </Show>
      </div>
      <Show when={guide()} keyed>
        {(saved) => <SavedContent {...props} guide={saved} />}
      </Show>
      <Show when={outline()}>
        {(snapshot) => (
          <section class="ap-guide-outline" data-changed-files="">
            <h4>{tr("Changed files")}</h4>
            <Revision value={snapshot()} />
            <Show when={snapshot().countMismatch}>
              <p>{tr("The file count differs from GitHub.")}</p>
            </Show>
            <ul>
              <For
                each={[...snapshot().files].sort((a, b) =>
                  a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
                )}
              >
                {(file) => (
                  <li>
                    <code>{file.path}</code> · {tr(kindText[file.kind])}{" "}
                    <span class="text-(--success-fg)">+{file.additions}</span>{" "}
                    <span class="text-(--danger-fg)">−{file.deletions}</span>
                  </li>
                )}
              </For>
            </ul>
          </section>
        )}
      </Show>
    </div>
  );
}
