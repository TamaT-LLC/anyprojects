import {
  type HandoffChatToCoordinatorCommand,
  isHidden,
  type Project,
  type SharedContextSection,
  type Thread,
} from "@anyprojects/contracts";
import {
  ArrowLeft,
  ArrowRightFromLine,
  Blocks,
  Command,
  FolderInput,
  Gauge,
  Inbox,
  PanelLeft,
  PanelRight,
  Plus,
  Target,
} from "lucide";
import { batch, createSignal, For, onCleanup, Show, useContext } from "solid-js";
import { ulid } from "ulid";
import type { EngineUsageFooterSummary } from "../engine-usage.js";
import { HostLabelContext } from "../host-label.js";
import { t as tr } from "../i18n/index.js";
import type { SpaceController } from "../space/controller.js";
import { chatMoveBlockedReason } from "./chat-move.js";
import { Icon } from "./Icon.js";
import type { RightPaneTab } from "./RightInspector.js";
import { Badge, Button, Card, Dialog } from "./ui/index.js";

export function createWorkspacePanels() {
  const compact = window.matchMedia("(width < 1060px)");
  const [isCompact, setCompact] = createSignal(compact.matches);
  const [left, setLeft] = createSignal(!compact.matches);
  const [right, setRight] = createSignal(false);
  const overlay = () => isCompact() && (left() || right());
  let restoreFocus: HTMLElement | null = null;

  const close = () => {
    if (!overlay() && !right()) return;
    if (isCompact()) setLeft(false);
    setRight(false);
    const target = restoreFocus;
    restoreFocus = null;
    if (
      target?.isConnected &&
      !target.closest("[hidden], [inert]") &&
      target.checkVisibility({ visibilityProperty: true })
    ) {
      target.focus({ preventScroll: true });
    } else {
      document.querySelector<HTMLElement>("[data-open-details]")?.focus();
    }
  };
  const focusProjects = () =>
    document
      .querySelector<HTMLElement>('[aria-controls="ap-left"]')
      ?.focus({ preventScroll: true });
  const resize = () => {
    const focusInSidebar = document.activeElement?.closest("#ap-left");
    // Settle the layout before deciding which trigger is still visible.
    batch(() => {
      setCompact(compact.matches);
      setLeft(!compact.matches);
    });
    if (compact.matches && right()) close();
    else if (compact.matches && focusInSidebar) focusProjects();
    // An open right panel keeps its original trigger when expanding to desktop.
    if (!right()) restoreFocus = null;
  };
  const open = (side: "left" | "right") => {
    if (side === "left" ? left() : right()) return;
    if (
      (side === "right" || isCompact()) &&
      document.activeElement instanceof HTMLElement &&
      !overlay()
    ) {
      restoreFocus = document.activeElement;
    }
    if (side === "left" || isCompact()) setLeft(side === "left");
    if (side === "right" || isCompact()) setRight(side === "right");
    if (isCompact()) document.getElementById(`ap-${side}`)?.focus({ preventScroll: true });
  };
  const handleEscape = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape" || ev.defaultPrevented || ev.isComposing) return;
    if (ev.target instanceof Element && ev.target.closest("dialog[open]")) return;
    if (document.querySelector("details[data-space-view-menu][open]")) return;
    if (overlay() || right()) close();
  };
  compact.addEventListener("change", resize);
  window.addEventListener("keydown", handleEscape);
  onCleanup(() => {
    compact.removeEventListener("change", resize);
    window.removeEventListener("keydown", handleEscape);
  });
  return {
    left,
    right,
    open,
    close,
    overlay,
    toggleLeft: () => {
      if (!left()) open("left");
      else if (isCompact()) close();
      else {
        setLeft(false);
        focusProjects();
      }
    },
    closeOverlay: () => {
      if (overlay()) close();
    },
  };
}

type Action = { label: string; run: () => void; disabled?: boolean };
export function CommandPaletteDialog(props: { actions: Action[]; close: () => void }) {
  const [query, setQuery] = createSignal("");
  const matches = () =>
    props.actions.filter((a) => a.label.toLowerCase().includes(query().trim().toLowerCase()));
  const choose = (a: Action) => {
    props.close();
    a.run();
  };
  return (
    <Dialog open title={tr("Quick actions")} onClose={props.close}>
      <div class="flex flex-col gap-1 p-3">
        <input
          class="ap-input"
          aria-label={tr("Search actions")}
          placeholder={tr("Search actions")}
          onInput={(e) => setQuery(e.currentTarget.value)}
          onKeyDown={(e) => {
            const first = matches()[0];
            if (first && !first.disabled && e.key === "Enter" && !e.isComposing) {
              e.preventDefault();
              choose(first);
            }
          }}
        />
        <For each={matches()}>
          {(a) => (
            <Button
              variant="ghost"
              class="justify-start"
              disabled={a.disabled}
              onClick={() => choose(a)}
            >
              {a.label}
            </Button>
          )}
        </For>
        <Button variant="ghost" onClick={props.close}>
          {tr("Close")}
        </Button>
      </div>
    </Dialog>
  );
}

export function WorkspaceHeader(props: {
  space: SpaceController;
  focusedProjectName: string | undefined;
  onFocusInSpace: () => void;
  onExitSpace: () => void;
  canEdit: boolean;
  movingChat: boolean;
  handingOffChat: boolean;
  canHandoffChat: boolean;
  projects: readonly Project[];
  onHandoffChat:
    | ((destination?: HandoffChatToCoordinatorCommand["destination"]) => void)
    | undefined;
  onNewChat: () => void;
  onMoveChat: (() => void) | undefined;
  otherUnread?: boolean;
  panels: ReturnType<typeof createWorkspacePanels>;
  projectName: string | undefined;
  projectGoal: SharedContextSection | undefined;
  onOpenGoal: () => void;
  thread: Thread | undefined;
  coordinator: Thread | undefined;
  closedRequestCount: number;
  onOpenCompletedRequests: () => void;
  arenaTitle: string | undefined;
  tab: RightPaneTab;
  attention: number;
  advisoryAttention?: number;
  onComposerAction?: ((action: "compare" | "commands") => void) | undefined;
  blockingAttention?: number;
  connected: boolean;
  onOpenPanel: (tab: RightPaneTab) => void;
  onSelectThread: (id: string) => void;
  usageSummary?: EngineUsageFooterSummary;
  onOpenUsage?: (anchor: HTMLElement) => void;
}) {
  const hostLabel = useContext(HostLabelContext);
  const focusLabel = () => (props.space.canReturn() ? tr("Back to Space") : tr("Focus in Space"));
  const inSpace = () => props.space.open();
  const [palette, setPalette] = createSignal(false);
  const count = () => props.blockingAttention || (props.advisoryAttention ?? props.attention);
  let view: HTMLDetailsElement | undefined;
  let picker: HTMLDivElement | undefined;
  let trigger: HTMLButtonElement | undefined;
  const [pickerChat, setPickerChat] = createSignal<string>();
  const handoffBlocked = () => {
    if (!props.connected) return tr("Connect to hand off this chat.");
    if (props.movingChat) return tr("Moving…");
    if (props.handingOffChat) return tr("Handing off…");
    if (chatMoveBlockedReason(props.thread?.status))
      return tr("Finish this chat and resolve pending requests before handing it off.");
    if (props.projectName !== undefined) {
      if (props.coordinator?.queuedPrompt) return tr("Coordinator already has a queued message.");
      if (
        !props.coordinator ||
        props.coordinator.status === "awaiting_permission" ||
        props.coordinator.status === "archived"
      )
        return tr("Coordinator is unavailable or waiting for approval.");
    }
    return props.canHandoffChat
      ? undefined
      : tr("Send a message in this chat before handing it off to Coordinator.");
  };
  const pickerOpen = () =>
    !!pickerChat() &&
    pickerChat() === props.thread?.id &&
    props.projectName === undefined &&
    !handoffBlocked();
  const handoff = (destination?: HandoffChatToCoordinatorCommand["destination"]) => {
    if (handoffBlocked()) return;
    if (!destination && props.projectName === undefined) {
      setPickerChat(pickerOpen() ? undefined : props.thread?.id);
      return;
    }
    setPickerChat(undefined);
    if (destination) props.onHandoffChat?.(destination);
    else props.onHandoffChat?.();
  };
  const dismissView = (e: PointerEvent) => {
    if (pickerOpen() && picker && !e.composedPath().includes(picker)) setPickerChat(undefined);
    if (view?.open && !e.composedPath().includes(view)) view.open = false;
  };
  const escapeView = (e: KeyboardEvent) => {
    if (e.key !== "Escape" || e.isComposing || e.defaultPrevented) return;
    if (pickerOpen()) {
      e.preventDefault();
      e.stopImmediatePropagation();
      setPickerChat(undefined);
      trigger?.focus();
      return;
    }
    if (!view?.open) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    view.open = false;
    view.querySelector<HTMLElement>("summary")?.focus();
  };
  const shortcut = (e: KeyboardEvent) => {
    if (
      !e.altKey &&
      !e.shiftKey &&
      (/Mac|iPhone|iPad|iPod/.test(navigator.platform)
        ? e.metaKey && !e.ctrlKey
        : e.ctrlKey && !e.metaKey) &&
      e.key.toLowerCase() === "k" &&
      !e.isComposing &&
      !e.defaultPrevented &&
      !document.querySelector("dialog[open]")
    ) {
      e.preventDefault();
      setPalette(true);
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("pointerdown", dismissView, true);
    window.addEventListener("keydown", escapeView, true);
    onCleanup(() => {
      window.removeEventListener("pointerdown", dismissView, true);
      window.removeEventListener("keydown", escapeView, true);
    });
    window.addEventListener("keydown", shortcut);
    onCleanup(() => window.removeEventListener("keydown", shortcut));
  }
  const actions = () => {
    const panel = (label: string, tab: RightPaneTab) => ({
      label,
      run: () => props.onOpenPanel(tab),
    });
    const items: Action[] = [panel(tr("Workspace decisions"), "inspector")];
    if (props.projectName)
      items.push(
        panel(tr("Evidence (Changes & Verification)"), "diff"),
        panel(tr("Shared Context"), "context"),
        panel(tr("Task Board"), "tasks"),
        panel(tr("Subscriptions"), "subs"),
      );
    const coordinator = props.coordinator;
    if (props.projectName && coordinator && props.closedRequestCount > 0)
      items.push({
        label: tr("Completed requests ({p0})", { p0: props.closedRequestCount }),
        run: () => {
          props.onSelectThread(coordinator.id);
          props.onOpenCompletedRequests();
        },
      });
    items.push(panel(tr("Project Settings"), "settings"), panel(tr("Remote Access"), "remote"));
    if (!inSpace() && props.onComposerAction && !props.arenaTitle && props.thread) {
      if (!chat())
        items.push({
          label: tr("Compare approaches…"),
          run: () => props.onComposerAction?.("compare"),
        });
      items.push({ label: tr("Commands"), run: () => props.onComposerAction?.("commands") });
    }
    if (props.projectName && !inSpace())
      items.push({ label: tr("Open Space"), run: props.onFocusInSpace });
    if (!inSpace() && props.canEdit && chat() && props.onHandoffChat)
      items.push({
        label: tr("Hand off to Coordinator"),
        run: () => handoff(),
        disabled: !!handoffBlocked(),
      });
    if (props.canEdit) items.push({ label: tr("New chat"), run: props.onNewChat });
    return items;
  };
  const worker = () => props.thread?.role === "worker" && !props.arenaTitle;
  const chat = () => props.thread?.role === "chat" && !props.arenaTitle;
  const label = () =>
    props.arenaTitle ?? (worker() || chat() ? props.thread?.title : props.projectName);
  const selected = (tab: RightPaneTab) => props.panels.right() && props.tab === tab;
  const toggle = (tab: RightPaneTab) =>
    selected(tab) ? props.panels.close() : props.onOpenPanel(tab);
  return (
    <header
      class="ap-header"
      style={inSpace() ? { gap: "0.25rem" } : undefined}
      data-chat={!inSpace() && chat()}
    >
      <Show when={hostLabel()}>
        {(host) => (
          <span class="ap-host-label" data-host-id={host().id} title={host().name}>
            {host().name}
          </span>
        )}
      </Show>
      <button
        type="button"
        class="ap-icon relative"
        hidden={props.panels.left()}
        aria-label={tr("Toggle projects")}
        aria-controls="ap-left"
        aria-expanded={props.panels.left()}
        onClick={props.panels.toggleLeft}
        title={tr("Toggle projects")}
      >
        <Icon name={PanelLeft} size={17} />
        <Show when={!props.panels.left() && props.otherUnread}>
          <span
            data-unread-dot="true"
            aria-hidden="true"
            class="absolute top-1 right-1 h-2 w-2 shrink-0 rounded-full bg-(--accent-fg)"
          />
        </Show>
      </button>
      <Show
        when={
          !inSpace() &&
          !props.panels.left() &&
          props.usageSummary?.hasAttention &&
          props.onOpenUsage
        }
      >
        {(openUsage) => (
          <button
            type="button"
            class="ap-icon ap-header-usage-btn"
            aria-label={
              props.usageSummary?.alertHeadline
                ? tr("Engine usage ({p0})", { p0: props.usageSummary.alertHeadline })
                : tr("Engine usage")
            }
            aria-haspopup="dialog"
            title={props.usageSummary?.alertHeadline ?? tr("Engine usage")}
            onClick={(ev) => openUsage()(ev.currentTarget)}
          >
            <Icon name={Gauge} size={16} />
            <Show when={props.usageSummary?.hasAttention}>
              <span
                class="ap-header-usage-dot"
                data-tone={props.usageSummary?.alertTone ?? "warning"}
                aria-hidden="true"
              />
            </Show>
          </button>
        )}
      </Show>
      <Show when={inSpace()}>
        <Button
          data-exit-space="true"
          size="sm"
          style={{ "padding-inline": "0.25rem" }}
          variant="ghost"
          aria-label={tr("Back")}
          title={tr("Back")}
          onClick={props.onExitSpace}
        >
          <Icon name={ArrowLeft} size={16} />
        </Button>
        <div
          class="flex min-w-0 flex-auto items-center gap-1"
          style={{ "flex-basis": "4rem", "margin-right": "auto" }}
        >
          <h1 class="truncate text-sm font-semibold">{tr("Space")}</h1>
          <Show when={props.focusedProjectName}>
            {(name) => (
              <Badge class="min-w-0 shrink truncate" style={{ "max-width": "11rem" }}>
                <span class="truncate">{name()}</span>
              </Badge>
            )}
          </Show>
        </div>
        <Button
          size="sm"
          style={{ "padding-inline": "0.25rem" }}
          aria-keyshortcuts="N Shift+N"
          data-space-next-attention="true"
          disabled={!props.space.queue().length}
          onClick={() => props.space.nextAttention()}
        >
          {tr("Attention")}{" "}
          <Badge
            tone={props.space.queue().some((item) => item.priority < 3) ? "privileged" : "neutral"}
          >
            {props.space.queue().length}
          </Badge>
        </Button>
        <details ref={view} class="relative" data-space-view-menu="true">
          <summary
            class="ap-ui-button"
            data-variant="ghost"
            data-size="sm"
            style={{ "padding-inline": "0.25rem" }}
            data-space-view-trigger="true"
          >
            {tr("View")}
          </summary>
          <div class="absolute right-0 z-50 mt-2 w-40">
            <Card>
              <div class="flex flex-col gap-2">
                <Show when={!props.space.isMobileCompanion}>
                  <fieldset
                    class="m-0 min-w-0 border-0 p-0 grid grid-cols-2 gap-1"
                    aria-label={tr("Floor view")}
                  >
                    <For each={["3d", "2d"] as const}>
                      {(mode) => (
                        <Button
                          size="sm"
                          style={{ "padding-inline": "0.25rem" }}
                          variant={props.space.effectiveRenderer() === mode ? "secondary" : "ghost"}
                          data-space-renderer-mode={mode}
                          aria-pressed={props.space.effectiveRenderer() === mode}
                          onClick={() => props.space.changeRenderer(mode)}
                        >
                          {mode.toUpperCase()}
                        </Button>
                      )}
                    </For>
                  </fieldset>
                </Show>
                <fieldset
                  class="m-0 min-w-0 border-0 p-0 grid grid-cols-2 gap-1"
                  aria-label={tr("Motion")}
                >
                  <For each={["live", "eco"] as const}>
                    {(mode) => (
                      <Button
                        size="sm"
                        style={{ "padding-inline": "0.25rem" }}
                        variant={props.space.motion() === mode ? "secondary" : "ghost"}
                        data-space-motion-mode={mode}
                        aria-pressed={props.space.motion() === mode}
                        onClick={() => props.space.changeMotion(mode)}
                      >
                        {mode === "live" ? tr("Live") : tr("Eco")}
                      </Button>
                    )}
                  </For>
                </fieldset>{" "}
                <Show
                  when={!props.space.isMobileCompanion && props.space.effectiveRenderer() === "3d"}
                >
                  <Button
                    size="sm"
                    style={{ "padding-inline": "0.25rem" }}
                    variant="ghost"
                    data-space-open-avatars="true"
                    class="w-full"
                    onClick={() => {
                      if (view) view.open = false;
                      props.space.setAvatarsOpen(true);
                    }}
                  >
                    {tr("Avatars")}
                  </Button>
                </Show>
              </div>
            </Card>
          </div>
        </details>
      </Show>
      <Show when={!inSpace()}>
        <Show when={(worker() || chat()) && props.coordinator}>
          {(coord) => (
            <button
              type="button"
              class="ap-icon"
              aria-label={chat() ? tr("Open Coordinator") : tr("Back to main chat")}
              onClick={() => props.onSelectThread(coord().id)}
              title={chat() ? tr("Open Coordinator") : tr("Back to main chat")}
            >
              <Icon name={ArrowLeft} size={17} />
            </button>
          )}
        </Show>
        <div class="min-w-0 flex-1">
          <Show when={worker() || (chat() && props.projectName) || props.arenaTitle}>
            <div class="truncate text-xs ap-ink-muted">{props.projectName}</div>
          </Show>
          <h1 class="truncate text-sm font-semibold" title={label()}>
            {label() ?? tr("Workspace")}
          </h1>
          <Show
            when={
              !worker() &&
              !chat() &&
              !props.arenaTitle &&
              props.projectName &&
              Boolean(props.projectGoal?.heading?.trim() || props.projectGoal?.body?.trim())
            }
          >
            <button
              type="button"
              class="ap-goal"
              title={props.projectGoal?.body || tr("View the project goal in shared context")}
              onClick={props.onOpenGoal}
            >
              <Icon name={Target} size={12} />
              <span class="truncate">{props.projectGoal?.heading || tr("Project goal")}</span>
            </button>
          </Show>
        </div>
      </Show>
      <Show when={!props.connected}>
        <span role="status" class="text-xs ap-ink-privileged">
          {tr("Offline")}
        </span>
      </Show>
      <nav
        aria-label={tr("Project tools")}
        style={inSpace() ? { "margin-left": "auto" } : undefined}
      >
        <Show when={!inSpace()}>
          <Show when={props.projectName !== undefined}>
            <Button
              size={props.space.canReturn() ? "sm" : "icon"}
              variant="ghost"
              data-focus-in-space="true"
              aria-label={focusLabel()}
              title={focusLabel()}
              onClick={props.onFocusInSpace}
            >
              <Show when={props.space.canReturn()} fallback={<Icon name={Blocks} size={17} />}>
                {focusLabel()}
              </Show>
            </Button>
          </Show>
          <Show when={props.canEdit && chat() && props.onMoveChat}>
            <button
              type="button"
              class="ap-shortcut ap-move-trigger"
              aria-haspopup="dialog"
              disabled={
                !props.connected ||
                props.movingChat ||
                props.handingOffChat ||
                !!chatMoveBlockedReason(props.thread?.status)
              }
              onClick={() => props.onMoveChat?.()}
              title={
                chatMoveBlockedReason(props.thread?.status) ??
                (props.projectName ? tr("Move chat") : tr("Add to project"))
              }
              aria-label={props.projectName ? tr("Move chat") : tr("Add to project")}
            >
              <Icon name={FolderInput} size={16} />
              <span>{props.projectName ? tr("Move") : tr("Add to project")}</span>
            </button>
          </Show>
          <Show when={props.canEdit && chat() && props.onHandoffChat}>
            <div class="relative" ref={picker}>
              <Button
                ref={trigger}
                size="sm"
                variant="ghost"
                class="ap-shortcut"
                data-handoff-chat="true"
                title={handoffBlocked() ?? tr("Hand off to Coordinator")}
                aria-label={tr("Hand off to Coordinator")}
                aria-expanded={props.projectName === undefined ? pickerOpen() : undefined}
                disabled={!!handoffBlocked()}
                onClick={() => handoff()}
              >
                <Icon name={ArrowRightFromLine} size={16} />
                <span>{props.handingOffChat ? tr("Handing off…") : tr("Hand off")}</span>
              </Button>
              <Show when={pickerOpen()}>
                <div class="absolute top-full -right-12 z-50 mt-2 w-60" data-handoff-menu="true">
                  <Card padding="sm">
                    <div class="flex flex-col gap-1 max-h-64 overflow-y-auto">
                      <For each={props.projects.filter((project) => !isHidden(project))}>
                        {(project) => (
                          <Button
                            size="sm"
                            variant="ghost"
                            class="justify-start"
                            data-handoff-target-project={project.id}
                            onClick={() => handoff({ kind: "project", projectId: project.id })}
                          >
                            <span class="truncate">{project.name}</span>
                          </Button>
                        )}
                      </For>
                      <Button
                        size="sm"
                        variant="ghost"
                        class="justify-start"
                        data-handoff-new-project="true"
                        aria-label={tr("Create project & hand off")}
                        title={tr("Create project & hand off")}
                        onClick={() =>
                          handoff({
                            kind: "new",
                            projectId: ulid(),
                            primaryThreadId: ulid(),
                            name: props.thread?.title.trim() || tr("New project"),
                          })
                        }
                      >
                        <Icon name={Plus} size={15} />
                        {tr("New project")}
                      </Button>
                    </div>
                  </Card>
                </div>
              </Show>
            </div>
          </Show>
          <button
            type="button"
            data-open-inbox="true"
            class="ap-inbox"
            aria-label={tr("Inbox, {p0} pending", { p0: count() })}
            aria-pressed={selected("inspector")}
            title={tr("Attention")}
            onClick={() => toggle("inspector")}
          >
            <Icon name={Inbox} size={17} />
            <Show when={count()}>
              <span>{tr("Attention")}</span>
            </Show>
            <Show when={count()}>
              <b>
                <Badge tone={props.blockingAttention ? "privileged" : "neutral"} aria-live="polite">
                  {count()}
                </Badge>
              </b>
            </Show>
          </button>
        </Show>
        <Button
          data-open-command-palette="true"
          variant="ghost"
          size="icon"
          aria-label={tr("Quick actions")}
          title={`${tr("Quick actions")} · ⌘K / Ctrl+K`}
          aria-keyshortcuts="Meta+k Control+k"
          onClick={() => setPalette(true)}
        >
          <Icon name={Command} size={16} />
        </Button>
        <Show when={palette()}>
          <CommandPaletteDialog actions={actions()} close={() => setPalette(false)} />
        </Show>
        <Show
          when={inSpace()}
          fallback={
            <button
              type="button"
              class="ap-icon"
              aria-controls="ap-right"
              aria-expanded={props.panels.right()}
              aria-label={tr("Toggle project details")}
              title={tr("Toggle project details")}
              data-open-details="true"
              onClick={() =>
                props.panels.right() ? props.panels.close() : props.onOpenPanel(props.tab)
              }
            >
              <Icon name={PanelRight} size={17} />
            </button>
          }
        >
          <Button
            size="sm"
            variant="ghost"
            aria-controls="ap-right"
            aria-expanded={props.panels.right()}
            aria-label={tr("Toggle project details")}
            title={tr("Toggle project details")}
            data-open-details="true"
            onClick={() =>
              props.panels.right() ? props.panels.close() : props.onOpenPanel("thread")
            }
          >
            <Icon name={PanelRight} size={17} />
          </Button>
        </Show>
      </nav>
    </header>
  );
}
