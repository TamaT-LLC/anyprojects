import {
  GITHUB_PR_NUMBER_MAX,
  GLOBAL_SCOPE,
  type GroupDetails,
  isGitOid,
  isHidden,
  isIntakeTerminalStatus,
  isSafeGroupTitle,
  MAX_PROJECT_INTAKE_TEXT_LENGTH,
  type ProjectIntakeCard,
  type RepoGroupContextDoc,
  type SharedContextSection,
} from "@anyprojects/contracts";
import {
  type Component,
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
} from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { ulid } from "ulid";
import { t as tr } from "../i18n/index.js";
import {
  activeGroup,
  createDetails,
  createGroupSubmission,
  type GroupActions,
} from "./group-actions.js";
import { Badge, Button, Card, FieldLabel, Input, Notice, Select, Textarea } from "./ui/index.js";

interface Draft {
  text: string;
  dispatchId: string;
  pending: boolean;
  error?: string | undefined;
}
export function createDispatchDrafts() {
  const [drafts, setDrafts] = createStore<Record<string, Draft | undefined>>({});
  return { drafts, setDrafts };
}
interface HomeProps {
  id: string;
  actions: GroupActions;
  drafts: ReturnType<typeof createDispatchDrafts>;
  unreadTurnId: (id: string) => string | null | undefined;
  focus: number;
  leftOpen: boolean;
  onProjects: () => void;
  onClose: () => void;
  onOpen: (projectId: string, threadId: string) => void;
  onSettings: () => void;
  onReviewClose: (id: string) => void;
}

export function GroupHome(props: HomeProps) {
  const { state, allowed } = props.actions;
  const name = () => state.repoGroups[props.id]?.name;
  return (
    <section
      class="ap-scroll min-w-0 flex-1 overflow-auto"
      data-group-home={props.id}
      data-group-ready={String(props.actions.ready())}
      data-group-access={allowed() ? "full" : "supervisor"}
    >
      <div class="mx-auto flex max-w-3xl flex-col gap-4 p-4">
        <header class="ap-header flex min-w-0 items-center gap-2">
          <Button
            size="sm"
            variant="ghost"
            hidden={props.leftOpen}
            aria-expanded={props.leftOpen}
            aria-controls="ap-left"
            onClick={props.onProjects}
          >
            {tr("Projects")}
          </Button>
          <h2 class="min-w-0 flex-1 truncate" title={name()}>
            {name()}
          </h2>
          <Show when={allowed()}>
            <Button size="sm" onClick={props.onSettings}>
              {tr("Group settings")}
            </Button>
          </Show>
          <Button size="sm" variant="ghost" data-close-group="" onClick={props.onClose}>
            {tr("Close")}
          </Button>
        </header>
        <Show when={allowed() && activeGroup(state, props.id)}>
          <GroupWorkspace {...props} />
        </Show>
      </div>
    </section>
  );
}

interface DispatchCardProps {
  cardKey: string;
  position: "home" | "inline" | "strip";
  consult?: {
    disabled: () => boolean;
    insert: (card: ProjectIntakeCard) => void;
  };
}

// 人間向けの表示名や抜粋を下書きに流用しない。許可した値だけで組み立て直す。
function resultDraft(card: ProjectIntakeCard) {
  const { status, result } = card;
  if (!isIntakeTerminalStatus(status) || !result) return;
  const numbers = result.mergedPrNumbers.filter(
    (n) => Number.isInteger(n) && n > 0 && n <= GITHUB_PR_NUMBER_MAX,
  );
  const shas = result.landedShas.filter(isGitOid);
  return JSON.stringify({
    project: isSafeGroupTitle(result.projectName) ? result.projectName : tr("Project name hidden"),
    outcome: status,
    ...(numbers.length ? { mergedPRs: numbers } : {}),
    ...(shas.length ? { landedShas: shas } : {}),
  });
}

function CoordinatorPanel(
  props: HomeProps & { cardKeys: readonly string[]; DispatchCard: Component<DispatchCardProps> },
) {
  const {
    actions,
    drafts: { drafts, setDrafts },
  } = props;
  const key = JSON.stringify([props.id, "coordinator"]);
  const draft = () => drafts[key];
  const [conversation, setConversation] = createStore<NonNullable<GroupDetails["coordinator"]>>({
    busy: false,
    activeTurnId: null,
    latestTurn: null,
    messages: [],
  });
  const DispatchCard = props.DispatchCard;
  const index = createMemo(() => {
    const inline = new Map<string, string[]>();
    const strip: string[] = [];
    const cards = actions.state.projectIntakes;
    for (const key of props.cardKeys) {
      const card = cards[key];
      if (!card?.originMessageId) continue;
      const list = inline.get(card.originMessageId) ?? [];
      list.push(key);
      inline.set(card.originMessageId, list);
      if (card.status === "waiting_on_user" || isIntakeTerminalStatus(card.status)) strip.push(key);
    }
    // 状態が変わっても元発話内の順番は動かさない。索引だけを要対応・終端時刻順に並べる。
    for (const list of inline.values()) list.sort();
    strip.sort((a, b) => {
      const left = cards[a],
        right = cards[b];
      if (!left || !right) return 0;
      return (
        Number(right.status === "waiting_on_user") - Number(left.status === "waiting_on_user") ||
        (right.terminalAt ?? right.createdAt) - (left.terminalAt ?? left.createdAt)
      );
    });
    return { inline, strip };
  });
  const stop = createGroupSubmission(actions);
  const cancel = () => {
    const turnId = conversation.activeTurnId;
    if (!turnId || !synced() || !conversation.busy) return;
    stop.submit(
      {
        type: "CancelGroupCoordinatorTurn",
        projectId: GLOBAL_SCOPE,
        repoGroupId: props.id,
        turnId,
      },
      () => {},
    );
  };
  const [synced, setSynced] = createSignal(false);
  createEffect(() => {
    setSynced(false);
    if (!actions.ready() || !actions.allowed()) return;
    onCleanup(
      actions.request("coordinator", props.id, false, (details) => {
        if (details.coordinator) {
          setConversation(reconcile(details.coordinator));
          setSynced(true);
        } else if (details.coordinatorChunk) {
          const { id, off, text } = details.coordinatorChunk;
          setConversation(
            "messages",
            (m) => m.id === id && m.status === "streaming" && m.text.length === off,
            (prev) => ({ ...prev, text: prev.text + text }),
          );
        }
      }),
    );
  });
  let composing = false;
  let input: HTMLTextAreaElement | undefined;
  const edit = (text: string) =>
    setDrafts(key, { text, pending: false, dispatchId: ulid(), error: undefined });
  const consult = {
    disabled: () => !actions.ready() || !actions.allowed() || !synced() || !!draft()?.pending,
    insert(card: ProjectIntakeCard) {
      if (consult.disabled() || composing) return;
      const ref = resultDraft(card);
      if (!ref) return;
      const before = draft()?.text ?? "";
      const text = before ? `${before}\n${ref}` : ref;
      if (text.length > MAX_PROJECT_INTAKE_TEXT_LENGTH) {
        setDrafts(key, { error: tr("Shorten the draft to add this result.") });
      } else edit(text);
      input?.focus?.();
      input?.scrollIntoView?.({ block: "center" });
    },
  };
  const disabled = () => !actions.ready() || !synced() || conversation.busy || !!draft()?.pending;
  const send = () => {
    const item = draft();
    if (disabled() || composing || !item?.text.trim()) return;
    setDrafts(key, { pending: true, error: undefined });
    actions.send(
      {
        type: "SendGroupPrompt",
        projectId: GLOBAL_SCOPE,
        repoGroupId: props.id,
        text: item.text,
        draftId: item.dispatchId,
      },
      (error) => {
        if (draft()?.dispatchId !== item.dispatchId) return;
        if (error) setDrafts(key, { pending: false, error });
        else setDrafts(key, undefined);
      },
    );
  };
  return (
    <Card tone="inset" disableBodyContainment>
      <div
        class="grid min-w-0 gap-3"
        data-group-conversation=""
        data-group-running={String(conversation.busy)}
      >
        <Show when={index().strip.length > 0}>
          <nav
            class="sticky top-0 z-10 min-w-0"
            data-group-strip=""
            aria-label={tr("Needs attention and recent results")}
          >
            <Card padding="sm">
              <strong>{tr("Needs attention and recent results")}</strong>
              <div class="ap-scroll grid max-h-40 gap-2 overflow-auto pt-2">
                <For each={index().strip}>
                  {(cardKey) => (
                    <DispatchCard cardKey={cardKey} position="strip" consult={consult} />
                  )}
                </For>
              </div>
            </Card>
          </nav>
        </Show>
        <div role="log" aria-label={tr("Group Coordinator")} class="grid min-w-0 gap-3">
          <For
            each={conversation.messages}
            fallback={
              <p>
                {tr(
                  "Send a message to start. The Coordinator can split work across projects in this Group.",
                )}
              </p>
            }
          >
            {(message) => (
              <div class="grid min-w-0 gap-1" data-group-message={message.id}>
                <strong>{message.role === "user" ? tr("You") : tr("Group Coordinator")}</strong>
                <p class="whitespace-pre-wrap wrap-anywhere">{message.text}</p>
                <Show when={message.status === "interrupted"}>
                  <Badge>{tr("Interrupted")}</Badge>
                </Show>
                <Show when={message.role === "user"}>
                  <For each={index().inline.get(message.id)}>
                    {(cardKey) => (
                      <DispatchCard cardKey={cardKey} position="inline" consult={consult} />
                    )}
                  </For>
                </Show>
              </div>
            )}
          </For>
        </div>
        <Show when={conversation.latestTurn?.status === "failed"}>
          <Notice tone="danger" data-group-turn-failed="">
            {conversation.latestTurn?.errorKind === "quota"
              ? tr("The Group Coordinator stopped because the engine reached its usage limit.")
              : tr("The Group Coordinator could not finish responding.")}
          </Notice>
        </Show>
        <FieldLabel class="grid min-w-0 gap-1">
          {tr("Ask the Group Coordinator")}
          <Textarea
            ref={input}
            data-group-draft=""
            rows={3}
            maxLength={MAX_PROJECT_INTAKE_TEXT_LENGTH}
            value={draft()?.text ?? ""}
            disabled={draft()?.pending}
            onInput={(e) => edit(e.currentTarget.value)}
            onCompositionStart={() => {
              composing = true;
            }}
            onCompositionEnd={() => {
              composing = false;
            }}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !composing &&
                !e.isComposing &&
                e.keyCode !== 229
              ) {
                e.preventDefault();
                send();
              }
            }}
          />
        </FieldLabel>
        <div class="flex items-center justify-end gap-2">
          <Show when={!synced()}>{tr("Waiting for sync…")}</Show>
          <Show when={conversation.busy}>
            <Badge>{tr("Running")}</Badge>
            <Button
              size="sm"
              data-group-stop=""
              disabled={!synced() || !conversation.activeTurnId || stop.disabled()}
              onClick={cancel}
              aria-label={tr("Stop the Group Coordinator")}
            >
              {tr("Stop")}
            </Button>
          </Show>
          <Button
            data-group-send=""
            size="sm"
            variant="primary"
            onClick={send}
            disabled={disabled() || !draft()?.text.trim()}
          >
            {tr("Send")}
          </Button>
        </div>
        <Show when={conversation.busy && stop.error()}>
          <Notice tone="danger">{stop.error()}</Notice>
        </Show>
        <Show when={draft()?.error}>
          <Notice tone="danger">{draft()?.error}</Notice>
        </Show>
      </div>
    </Card>
  );
}

function GroupWorkspace(props: HomeProps) {
  const [talk, setTalk] = createSignal(false);
  const { state } = props.actions;
  const group = () => activeGroup(state, props.id);
  const [target, setTarget] = createSignal("");
  const [discoveries, setDiscoveries] = createSignal(false);
  const details = createDetails(props.actions, "group", props.id, discoveries);
  const projects = createMemo(() =>
    Object.values(state.projects).filter((p) => p.repoGroupId === props.id && !isHidden(p)),
  );
  const cards = createMemo(() =>
    Object.entries(state.projectIntakes)
      .filter(([, c]) => state.projects[c.projectId]?.repoGroupId === props.id)
      .sort(
        ([, a], [, b]) =>
          Number(b.status === "waiting_on_user") - Number(a.status === "waiting_on_user") ||
          b.createdAt - a.createdAt,
      ),
  );
  const labels = {
    pending: "Pending delivery",
    running: "Running",
    waiting_on_user: "Waiting for your response",
    completed: "Completed",
    failed: "Failed",
    cancelled: "Cancelled",
    outcome_unknown: "Outcome unknown",
    interrupted: "Interrupted",
  } as const;
  let composer: HTMLTextAreaElement | undefined;
  createEffect(() => {
    if (props.focus) {
      setTarget("");
      composer?.focus();
    }
  });

  function DispatchInput(p: { projectId: string; cardKey?: string }) {
    const { drafts, setDrafts } = props.drafts;
    const key = () => JSON.stringify([props.id, p.projectId, p.cardKey]);
    const draft = () => drafts[key()];
    const valid = () => !p.projectId || projects().some((item) => item.id === p.projectId);
    const disabled = () => !valid() || !group() || !props.actions.ready() || !!draft()?.pending;
    let composing = false;
    const send = () => {
      const k = key(),
        item = drafts[k],
        g = group();
      if (composing || disabled() || !item?.text.trim() || !g) return;
      const { text, dispatchId } = item;
      setDrafts(k, { pending: true, error: undefined });
      props.actions.send(
        p.projectId
          ? {
              type: "EnqueueProjectIntake",
              projectId: p.projectId,
              repoGroupId: g.id,
              dispatchId,
              targets: [{ projectId: p.projectId, text }],
            }
          : {
              type: "CreateProject",
              repoGroupId: g.id,
              expectedGroupVersion: g.version,
              initialIntake: { text, dispatchId },
            },
        (error) => {
          if (drafts[k]?.dispatchId !== dispatchId) return;
          if (error) setDrafts(k, { pending: false, error });
          else setDrafts(k, undefined);
        },
      );
    };
    return (
      <div class="grid min-w-0 gap-2" data-dispatch-input={p.cardKey ? "reply" : "new"}>
        <FieldLabel class="grid min-w-0 gap-1">
          <span data-dispatch-target={p.projectId} class="truncate">
            {p.projectId
              ? tr("To {p0}", {
                  p0: state.projects[p.projectId]?.name ?? tr("Unavailable project"),
                })
              : tr("New project")}
          </span>
          <Textarea
            ref={(el) => {
              if (!p.cardKey) composer = el;
            }}
            rows={p.cardKey ? 2 : 3}
            maxLength={MAX_PROJECT_INTAKE_TEXT_LENGTH}
            placeholder={
              p.cardKey
                ? tr("Reply directly to the Coordinator")
                : tr("Describe the work in one sentence")
            }
            value={draft()?.text ?? ""}
            disabled={!valid() || draft()?.pending}
            onCompositionStart={() => {
              composing = true;
            }}
            onCompositionEnd={() => {
              composing = false;
            }}
            onInput={(e) =>
              setDrafts(key(), {
                text: e.currentTarget.value,
                dispatchId: ulid(),
                pending: false,
                error: undefined,
              })
            }
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.isComposing &&
                e.keyCode !== 229 &&
                !composing
              ) {
                e.preventDefault();
                send();
              }
            }}
          />
        </FieldLabel>
        <div class="flex items-center justify-end gap-2">
          <Show when={!props.actions.ready()}>{tr("Waiting for sync…")}</Show>
          <Button
            data-dispatch-send=""
            variant="primary"
            size="sm"
            disabled={disabled() || !draft()?.text.trim()}
            onClick={send}
          >
            {tr("Send")}
          </Button>
        </div>
        <Show when={draft()?.error}>
          <Notice tone="danger">{draft()?.error}</Notice>
        </Show>
      </div>
    );
  }
  function DispatchCard(p: DispatchCardProps) {
    const compact = p.position === "strip";
    return (
      <Show when={state.projectIntakes[p.cardKey]}>
        {(card) => {
          const project = () => state.projects[card().projectId];
          const status = () => card().status;
          const heading = (
            <div class="flex min-w-0 flex-wrap items-center gap-2">
              <strong class="min-w-16 flex-1 truncate" title={project()?.name}>
                {project()?.name}
              </strong>
              <Badge
                tone={
                  status() === "completed"
                    ? "success"
                    : status() === "failed" || status() === "interrupted"
                      ? "danger"
                      : status() === "waiting_on_user"
                        ? "privileged"
                        : "accent"
                }
              >
                {tr(labels[status()])}
              </Badge>
              <Button
                size="sm"
                data-dispatch-history=""
                onClick={() => props.onOpen(card().projectId, card().coordinatorThreadId)}
              >
                {tr("Open history")}
              </Button>
              <Show when={p.consult && isIntakeTerminalStatus(status()) && card().result}>
                <Button
                  size="sm"
                  disabled={p.consult?.disabled()}
                  data-group-consult=""
                  onClick={() => p.consult?.insert(card())}
                >
                  {tr("Consult with result")}
                </Button>
              </Show>
              <Show when={p.position === "inline" && project() && !isHidden(project())}>
                <Button
                  size="sm"
                  variant="ghost"
                  data-dispatch-close=""
                  disabled={!props.actions.ready()}
                  onClick={() => props.onReviewClose(card().projectId)}
                >
                  {tr("Review before closing")}
                </Button>
              </Show>
            </div>
          );
          if (compact)
            return (
              <div data-strip-key={p.cardKey} data-dispatch-status={status()}>
                {heading}
              </div>
            );
          return (
            <Card
              data-dispatch-key={p.position === "home" ? p.cardKey : undefined}
              data-inline-key={p.position === "inline" ? p.cardKey : undefined}
              data-dispatch-status={status()}
            >
              <div class="grid min-w-0 gap-3">
                {heading}
                <Show
                  when={
                    card().excerptTurnId &&
                    props.unreadTurnId(card().coordinatorThreadId) === card().excerptTurnId &&
                    card().excerpt
                  }
                >
                  {(text) => (
                    <p class="wrap-anywhere" data-dispatch-excerpt="">
                      {text()}
                    </p>
                  )}
                </Show>
                <Show when={project() && !isHidden(project())}>
                  <DispatchInput projectId={card().projectId} cardKey={p.cardKey} />
                </Show>
              </div>
            </Card>
          );
        }}
      </Show>
    );
  }
  return (
    <>
      <Card>
        <div class="grid min-w-0 gap-3">
          <Select
            aria-label={tr("Dispatch target")}
            value={target()}
            onChange={(e) => setTarget(e.currentTarget.value)}
          >
            <option value="">{tr("Create a new project")}</option>
            <Show when={target() && !projects().some((p) => p.id === target())}>
              <option value={target()} disabled>
                {tr("Unavailable project")}
              </option>
            </Show>
            <For each={projects()}>{(p) => <option value={p.id}>{p.name}</option>}</For>
          </Select>
          <DispatchInput projectId={target()} />
        </div>
      </Card>
      <div class="grid gap-2">
        <Button data-group-talk="" aria-expanded={talk()} onClick={() => setTalk((v) => !v)}>
          {tr("Ask the Group Coordinator")}
        </Button>
        <Show when={talk()}>
          <CoordinatorPanel
            {...props}
            cardKeys={cards().map(([key]) => key)}
            DispatchCard={DispatchCard}
          />
        </Show>
        <For each={details()?.closeProposals}>
          {(id) => (
            <Show when={projects().find((p) => p.id === id)}>
              {(project) => (
                <Card>
                  <div class="flex flex-wrap items-center justify-between gap-2">
                    <p class="wrap-anywhere">
                      {tr("The Coordinator suggests closing {p0}.", { p0: project().name })}
                    </p>
                    <Button
                      size="sm"
                      data-group-review-close={id}
                      disabled={!props.actions.ready()}
                      onClick={() => props.onReviewClose(id)}
                    >
                      {tr("Review before closing")}
                    </Button>
                  </div>
                </Card>
              )}
            </Show>
          )}
        </For>
      </div>
      <details>
        <summary>
          {tr("Group assets")} · {tr("Shared Context")}
        </summary>
        <div class="grid gap-3 py-3">
          <Card tone="inset">
            <p>
              {tr("Worker slots used")} · {details()?.workers ?? "–"} /{" "}
              {group()?.maxConcurrentWorkers}
            </p>
            <p>
              Coordinator · {group()?.defaultCoordinatorEngine} / Worker ·{" "}
              {group()?.defaultWorkerEngine} · {group()?.routingPreset ?? "balanced"}
            </p>
            <For
              each={Object.values(state.repoGroupRepositories).filter(
                (r) => r.repoGroupId === props.id,
              )}
              fallback={<p>{tr("No repositories or folders")}</p>}
            >
              {(r) => (
                <div class="flex min-w-0 flex-wrap items-center gap-2 py-1">
                  <Badge>{r.kind === "folder" ? tr("Local folder") : "Git"}</Badge>
                  <span class="truncate" title={r.rootPath}>
                    {r.rootPath}
                  </span>
                  <small>
                    {r.defaultBaseBranch} · {tr("Verification commands")}{" "}
                    {r.verificationSpec?.commands.length ?? 0}
                  </small>
                </div>
              )}
            </For>
          </Card>
          <Show when={details()?.architecture}>
            {(doc) => <ContextDocument doc={doc()} actions={props.actions} />}
          </Show>
          <Show
            when={discoveries()}
            fallback={
              <Button onClick={() => setDiscoveries(true)}>{tr("Load discoveries")}</Button>
            }
          >
            <Show when={details()?.discoveries} fallback={tr("Loading…")}>
              {(doc) => <ContextDocument doc={doc()} actions={props.actions} />}
            </Show>
          </Show>
        </div>
      </details>
      <h3>{tr("Live dispatches")}</h3>
      <For
        each={cards().map(([key]) => key)}
        fallback={<Notice>{tr("No dispatches yet.")}</Notice>}
      >
        {(cardKey) => <DispatchCard cardKey={cardKey} position="home" />}
      </For>
    </>
  );
}

function ContextDocument(props: { doc: RepoGroupContextDoc; actions: GroupActions }) {
  const [draft, setDraft] = createSignal<{ version: number; sections: SharedContextSection[] }>();
  const { error, busy, disabled, submit } = createGroupSubmission(props.actions);
  const save = () => {
    const d = draft(),
      g = activeGroup(props.actions.state, props.doc.repoGroupId);
    if (!d || !g) return;
    submit(
      {
        type: "UpdateRepoGroup",
        projectId: GLOBAL_SCOPE,
        repoGroupId: g.id,
        expectedVersion: g.version,
        contextEdit: {
          docName: props.doc.docName,
          expectedDocVersion: d.version,
          sections: d.sections,
        },
      },
      () => setDraft(undefined),
    );
  };
  const patch = (id: string, values: Partial<SharedContextSection>) =>
    setDraft(
      (d) =>
        d && {
          ...d,
          sections: d.sections.map((s) => (s.sectionId === id ? { ...s, ...values } : s)),
        },
    );
  return (
    <Card>
      <div class="grid gap-2">
        <strong>
          {props.doc.docName === "architecture" ? tr("Architecture") : tr("Discoveries")} · v
          {props.doc.version}
        </strong>
        <Show
          when={draft()}
          fallback={
            <>
              <For each={props.doc.sections}>
                {(s) => (
                  <div class="wrap-anywhere">
                    <strong>{s.heading}</strong>
                    <p class="whitespace-pre-wrap">{s.body}</p>
                  </div>
                )}
              </For>
              <Button
                disabled={busy()}
                size="sm"
                onClick={() =>
                  setDraft({ version: props.doc.version, sections: [...props.doc.sections] })
                }
              >
                {tr("Edit")}
              </Button>
            </>
          }
        >
          {(d) => (
            <>
              <For each={d().sections.map((s) => s.sectionId)}>
                {(id) => {
                  const section = () => d().sections.find((s) => s.sectionId === id);
                  return (
                    <>
                      <Input
                        disabled={busy()}
                        aria-label={tr("Section heading")}
                        value={section()?.heading}
                        onInput={(e) => patch(id, { heading: e.currentTarget.value })}
                      />
                      <Textarea
                        disabled={busy()}
                        rows={4}
                        aria-label={tr("Section body")}
                        value={section()?.body}
                        onInput={(e) => patch(id, { body: e.currentTarget.value })}
                      />
                      <Button
                        disabled={busy()}
                        size="sm"
                        onClick={() =>
                          setDraft({
                            ...d(),
                            sections: d().sections.filter((s) => s.sectionId !== id),
                          })
                        }
                      >
                        {tr("Remove")}
                      </Button>
                    </>
                  );
                }}
              </For>
              <Show when={d().version !== props.doc.version}>
                <Notice tone="caution">
                  {tr("This document changed. Cancel and review the latest version.")}
                </Notice>
              </Show>
              <div class="flex flex-wrap gap-2">
                <Button
                  disabled={busy()}
                  size="sm"
                  onClick={() =>
                    setDraft({
                      ...d(),
                      sections: [...d().sections, { sectionId: ulid(), heading: "", body: "" }],
                    })
                  }
                >
                  {tr("Add")}
                </Button>
                <Button size="sm" disabled={busy()} onClick={() => setDraft(undefined)}>
                  {tr("Cancel")}
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={
                    disabled() ||
                    d().version !== props.doc.version ||
                    d().sections.some((s) => !s.heading.trim() || !s.body.trim())
                  }
                  onClick={save}
                >
                  {tr("Save")}
                </Button>
              </div>
              <Show when={error()}>
                <Notice tone="danger">{error()}</Notice>
              </Show>
            </>
          )}
        </Show>
      </div>
    </Card>
  );
}
