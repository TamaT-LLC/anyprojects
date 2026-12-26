import {
  CHAT_SCOPE,
  type DesktopHostConnection,
  type DesktopHostMutationResult,
  type DesktopHostsSnapshot,
  type DesktopHostTransport,
  type DesktopNavigateRequest,
  LOCAL_DESKTOP_HOST_ID as LOCAL,
  type UpsertDesktopHostInput,
  validateUpsertDesktopHostInput,
} from "@anyprojects/contracts";
import {
  batch,
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  onCleanup,
  untrack,
} from "solid-js";
import { type DesktopHostsBridge, reportDesktopUnsavedDraftState } from "./desktop-bridge.js";
import {
  type AttentionState,
  type AttentionThread,
  attentionItems,
  diffHostAttention,
  type PendingItem,
  terminalKind,
} from "./host-attention.js";
import { resolveHostLabels } from "./host-label.js";
import { createHostRuntime, type HostRuntime } from "./host-runtime.js";
import { t as tr } from "./i18n/index.js";
import { consumeLocalWsTokenFromWindow, consumePairingTokenFromWindow } from "./remote-auth.js";
import { releaseSharedShikiResources } from "./shiki-client.js";
import type { EpochClaim } from "./ws-client.js";

export type HostSessionPool = ReturnType<typeof createHostSessionPool>;
export type HostDestination = Pick<DesktopNavigateRequest, "hostId" | "projectId" | "threadId">;
type NavigationProblem = "missing" | "disconnected" | "target" | "unavailable";

// SSH のローカル転送ポートや認証情報の更新だけでは接続先は変わらない。
function destination(transport: DesktopHostTransport) {
  switch (transport.kind) {
    case "local":
      return "local";
    case "ws":
      return transport.wsUrl;
    case "ssh":
      return JSON.stringify([transport.sshTarget, transport.sshPort, transport.remotePort]);
  }
}

function displayText(value: string) {
  return Array.from(value, (c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? " " : c))
    .join("")
    .trim()
    .slice(0, 256);
}

function monitorHost(runtime: HostRuntime, id: string, bridge: DesktopHostsBridge) {
  return createRoot((dispose) => {
    const [generation, setGeneration] = createSignal<number | null>(null);
    const [unread, setUnread] = createSignal<ReadonlySet<string>>(new Set());
    const { state } = runtime.store;
    const threads = createMemo<AttentionThread[]>(() => {
      const byThread = new Map<string, { approval: PendingItem[]; question: PendingItem[] }>();
      const pending = (id: string) => {
        let items = byThread.get(id);
        if (!items) {
          items = { approval: [], question: [] };
          byThread.set(id, items);
        }
        return items;
      };
      for (const p of Object.values(state.permissions)) {
        if (p.status === "pending")
          pending(p.threadId).approval.push({ id: p.id, untrusted: p.trustLevel === "untrusted" });
      }
      const privilegedCounts = new Map<string, number>();
      for (const command of Object.values(state.privilegedCommands)) {
        if (command.status !== "awaiting_approval") continue;
        pending(command.threadId).approval.push({ id: command.operationId });
        privilegedCounts.set(command.threadId, (privilegedCounts.get(command.threadId) ?? 0) + 1);
      }
      for (const q of Object.values(state.elicitations)) {
        if (q.status === "pending") pending(q.threadId).question.push({ id: q.id });
      }
      return Object.values(state.threadSummaries)
        .filter((t) => t.status !== "archived" && (!t.library || t.library.status === "active"))
        .map((t) => {
          if (
            t.projectId !== state.loadedProjectId ||
            (!state.threads[t.id] && !byThread.has(t.id))
          )
            return { ...t };
          const items = pending(t.id);
          const pendingElicitationCount = items.question.length;
          for (const surface of t.pendingInteractive ?? [])
            items.question.push({ id: surface.id, untrusted: surface.untrusted });
          return {
            ...t,
            pending: items,
            pendingPermissionCount: items.approval.length - (privilegedCounts.get(t.id) ?? 0),
            pendingPrivilegedCount: privilegedCounts.get(t.id) ?? 0,
            pendingElicitationCount,
          };
        });
    });
    let previous: AttentionState | null = null;
    let reported = "";
    createEffect(() => {
      const connectionGen = generation();
      const verified = runtime.ws.workspaceVerified();
      const epoch = state.epoch;
      if (connectionGen === null) {
        reported = "";
        return;
      }
      const next =
        verified && epoch ? diffHostAttention(previous, { epoch, threads: threads() }) : null;
      const pendingApprovals = next?.pendingApprovals ?? 0;
      const pendingQuestions = next?.pendingQuestions ?? 0;
      const signature = JSON.stringify([connectionGen, pendingApprovals, pendingQuestions]);
      if (id !== LOCAL && reported !== signature) {
        reported = signature;
        void bridge
          .reportHostAttention?.({ hostId: id, connectionGen, pendingApprovals, pendingQuestions })
          .catch(() => undefined);
      }
      if (!next) return;
      const pending = new Set(previous?.epoch === epoch ? untrack(unread) : []);
      previous = next.state;
      for (const key of pending) {
        const thread = next.state.threads.get(key);
        if (!thread || !terminalKind(thread)) pending.delete(key);
      }
      for (const { thread, kind, eventId, untrusted } of next.changes) {
        if (kind === "completed" || kind === "failed") pending.add(thread.id);
        if (
          id === LOCAL ||
          (runtime.foreground() && typeof document !== "undefined" && document.hasFocus?.())
        )
          continue;
        void bridge
          .notifyHostEvent?.({
            hostId: id,
            connectionGen,
            eventId,
            kind,
            projectId: thread.projectId,
            threadId: thread.id,
            projectName:
              thread.projectId === CHAT_SCOPE
                ? tr("Chats")
                : displayText(state.projects[thread.projectId]?.name ?? "") || thread.projectId,
            threadTitle: displayText(thread.title) || thread.id,
            ...(untrusted ? { untrusted: true } : {}),
          })
          .catch(() => undefined);
      }
      setUnread(pending);
    });
    createEffect(() => {
      const selected = state.selectedThreadId;
      if (
        runtime.foreground() &&
        selected &&
        !state.selectedArenaId &&
        state.projectId === state.loadedProjectId &&
        unread().has(selected)
      ) {
        const remaining = new Set(unread());
        remaining.delete(selected);
        setUnread(remaining);
      }
    });
    return { dispose, setGeneration, items: createMemo(() => attentionItems(threads(), unread())) };
  }, null);
}

export function createHostSessionPool(bridge: DesktopHostsBridge) {
  return createRoot((dispose) => {
    // 接続情報は IPC で受け取る。隔離フレームを作る前に起動 URL の認証情報も除く。
    consumePairingTokenFromWindow();
    consumeLocalWsTokenFromWindow();
    const runtimes = new Map<string, HostRuntime>();
    const monitors = new Map<string, ReturnType<typeof monitorHost>>();
    const epochOwners = new Map<string, string>();
    const generations = new Map<string, number>();
    const requests = new Map<string, DesktopHostConnection>();
    const removing = new Set<string>();
    const [snapshot, setSnapshot] = createSignal<DesktopHostsSnapshot>();
    const [problem, setProblem] = createSignal<NavigationProblem>();
    const [managerOpen, setManagerOpen] = createSignal(false);
    const [navigation, setNavigation] = createSignal<{
      seq: number;
      request: HostDestination;
      selected?: { connectionGen: number; confirmed: WeakSet<object> };
    }>();
    let navigationSeq = 0;
    let stopped = false;
    const activeId = () => snapshot()?.activeHostId ?? LOCAL;
    const activeRuntime = createMemo(() => snapshot() && runtimes.get(activeId()));
    const labels = createMemo(() => resolveHostLabels(snapshot()?.hosts ?? []));
    const label = (id: string) => labels().get(id) ?? id;
    const connections = () => snapshot()?.connections ?? [];
    const multiple = () =>
      connections().filter((c) => c.hostId !== LOCAL || c.phase === "ready").length >= 2;
    const currentLabel = () =>
      multiple() ? { id: activeId(), name: label(activeId()) } : undefined;

    function releaseEpoch(id: string) {
      for (const [epoch, owner] of epochOwners) if (owner === id) epochOwners.delete(epoch);
    }

    function claim(id: string, epoch: string): EpochClaim {
      const owner = epochOwners.get(epoch);
      if (owner && owner !== id) return { accepted: false, duplicateOf: owner };
      if (!owner) {
        releaseEpoch(id);
        epochOwners.set(epoch, id);
      }
      return { accepted: true };
    }

    function drop(id: string) {
      requests.delete(id);
      monitors.get(id)?.dispose();
      monitors.delete(id);
      runtimes.get(id)?.dispose();
      runtimes.delete(id);
      releaseEpoch(id);
    }

    function changesDestination(id: string, transport: DesktopHostTransport) {
      const previous = snapshot()?.hosts.find((h) => h.id === id);
      return !!previous && destination(previous.transport) !== destination(transport);
    }

    function synchronize(c: DesktopHostConnection, next: DesktopHostsSnapshot) {
      const { hostId: id, connectionGen, phase } = c;
      const host = next.hosts.find((h) => h.id === id);
      // 保存結果の IPC 応答より先に一覧が届く。新しい転送先を渡す前に、
      // 旧ソケット・転送中の添付・待ち行列をまとめて旧 runtime と切り離す。
      if (host && changesDestination(id, host.transport)) drop(id);
      let runtime = runtimes.get(id);
      if (!runtime) {
        runtime = createHostRuntime({
          hostId: id,
          foreground: next.activeHostId === id,
          endpoint: null,
          acceptEpoch: (epoch) => claim(id, epoch),
        });
        runtimes.set(id, runtime);
        monitors.set(id, monitorHost(runtime, id, bridge));
      }
      runtime.setForeground(next.activeHostId === id);
      const last = requests.get(id);
      if (last?.connectionGen === connectionGen && last.phase === phase) {
        // 同じ世代で転送先だけ変わる場合も、古い IPC 応答より最新の endpoint を優先する。
        if (
          phase === "ready" &&
          next.endpoint.hostId === id &&
          next.endpoint.connectionGen === connectionGen &&
          next.endpoint.wsUrl
        ) {
          requests.set(id, c);
          runtime.updateEndpoint(next.endpoint);
        }
        return;
      }
      requests.set(id, c);
      monitors.get(id)?.setGeneration(phase === "ready" ? connectionGen : null);
      runtime.updateEndpoint(null);
      if (phase !== "ready") return;
      const apply = (endpoint: DesktopHostsSnapshot["endpoint"] | null) => {
        if (stopped || requests.get(id) !== c || runtimes.get(id) !== runtime) return;
        if (endpoint?.hostId === id && endpoint.connectionGen === connectionGen && endpoint.wsUrl)
          runtime.updateEndpoint(endpoint);
        else requests.delete(id);
      };
      if (
        next.endpoint.hostId === id &&
        next.endpoint.connectionGen === connectionGen &&
        next.endpoint.wsUrl
      )
        apply(next.endpoint);
      else void bridge.getHostEndpoint(id).then(apply, () => apply(null));
    }

    function receive(next: DesktopHostsSnapshot) {
      if (stopped || next.snapshotSeq <= (untrack(snapshot)?.snapshotSeq ?? -1)) return;
      const list = next.connections ?? [];
      if (list.some((c) => c.connectionGen < (generations.get(c.hostId) ?? -1))) return;
      const live = new Set(list.map((c) => c.hostId));
      batch(() =>
        untrack(() => {
          for (const id of runtimes.keys()) if (!live.has(id) && !removing.has(id)) drop(id);
          for (const c of list) {
            generations.set(c.hostId, c.connectionGen);
            synchronize(c, next);
          }
          setSnapshot(next);
        }),
      );
    }

    function connection(id: string) {
      return connections().find((c) => c.hostId === id);
    }
    const verified = (id: string) => connection(id) && runtimes.get(id)?.ws.workspaceVerified();
    const duplicateOf = (id: string) => connection(id) && runtimes.get(id)?.ws.duplicateOf();
    function status(id: string) {
      const c = connection(id);
      const ws = runtimes.get(id)?.ws;
      const owner = duplicateOf(id);
      if (owner) return tr("Connected to the same AnyProjects as {p1}.", { p1: label(owner) });
      if (!c || c.phase === "disconnected") return tr("Not connected");
      if (c.code === "credentials_unavailable")
        return tr("Edit this host and enter the token again.");
      if (c.phase === "error") return tr("Connection error. Check the SSH tunnel.");
      if (c.phase === "connecting" || !ws) return tr("Connecting…");
      if (ws.authState() !== "ok") return tr("Authentication required");
      if (ws.status() === "reconnecting") return tr("reconnecting");
      if (ws.status() === "disconnected") return tr("Connection failed");
      return ws.workspaceVerified() ? tr("connected") : tr("Connecting…");
    }
    const otherHosts = createMemo(() =>
      connections()
        .filter((c) => c.hostId !== activeId() && (c.hostId !== LOCAL || c.phase === "ready"))
        .map((c) => {
          const id = c.hostId;
          const runtime = runtimes.get(id);
          const item = runtime?.ws.workspaceVerified() ? monitors.get(id)?.items()[0] : undefined;
          return {
            id,
            name: label(id),
            item,
            projectName: !item
              ? ""
              : item.thread.projectId === CHAT_SCOPE
                ? tr("Chats")
                : (runtime?.store.state.projects[item.thread.projectId]?.name ??
                  item.thread.projectId),
            issue: runtime?.ws.workspaceVerified() ? null : status(id),
          };
        }),
    );

    function navigate(request: HostDestination) {
      const current = runtimes.get(activeId());
      if ((request.hostId ?? LOCAL) !== activeId() && current?.hasSurfaceDraft()) {
        if (!window.confirm(tr("Switch hosts with unsaved surface changes?"))) return;
        current.ws.flushSurfaceDrafts();
      }
      const seq = ++navigationSeq;
      setProblem(undefined);
      setNavigation({ request, seq });
    }
    function attachmentsToDiscard(target: HostRuntime, request: HostDestination) {
      const { projectId, threadId } = request;
      const { state } = target.store;
      if (
        (!projectId || projectId === state.projectId) &&
        (!threadId || (!state.composingChat && threadId === state.selectedThreadId))
      )
        return [];
      return target.drafts.attachmentState.entries();
    }

    let selecting = 0;
    createEffect(() => {
      const job = navigation();
      const current = snapshot();
      if (!job || !current) return;
      const { seq, request } = job;
      const id = request.hostId ?? LOCAL;
      const fail = (reason: NavigationProblem) => {
        setProblem(reason);
        setNavigation(undefined);
      };
      if (!current.hosts.some((host) => host.id === id)) return fail("missing");
      const target = runtimes.get(id);
      const c = connection(id);
      if (!target || !c || c.phase === "disconnected") return fail("disconnected");
      const confirmDiscard = () =>
        window.confirm(
          tr("Discard unsent attachments on {p0} and open another conversation?", {
            p0: label(id),
          }),
        );
      if (!job.selected) {
        if (selecting === seq) return;
        // 古い preload でも、暗黙に接続する selectHost には戻さない。
        if (typeof bridge.selectConnectedHost !== "function") return fail("unavailable");
        const entries = attachmentsToDiscard(target, request);
        if (entries.length && !confirmDiscard()) {
          setNavigation(undefined);
          return;
        }
        const selected = { connectionGen: c.connectionGen, confirmed: new WeakSet(entries) };
        selecting = seq;
        void bridge.selectConnectedHost(id, c.connectionGen).then(
          (result) => {
            if (stopped || navigationSeq !== seq || !untrack(navigation)) return;
            if (!result.ok)
              return fail(result.code === "invalid_host" ? "disconnected" : "unavailable");
            if (result.snapshot) receive(result.snapshot);
            if (untrack(navigation)?.seq === seq) setNavigation({ ...job, selected });
          },
          () => {
            if (!stopped && navigationSeq === seq) fail("unavailable");
          },
        );
        return;
      }
      // 照合を待つ間の手動切替を優先する。
      if (current.activeHostId !== id || job.selected.connectionGen !== c.connectionGen) {
        setNavigation(undefined);
        return;
      }
      if (c.phase === "error" || target.ws.duplicateOf()) {
        setNavigation(undefined);
        setManagerOpen(true);
        return;
      }
      if (!target.ws.workspaceVerified() || !target.restoredSavedSelection()) return;
      const { store } = target;
      const { projectId, threadId } = request;
      const thread = threadId
        ? (store.state.threadSummaries[threadId] ?? store.state.threads[threadId])
        : null;
      const project = projectId ?? thread?.projectId;
      if (
        (threadId && (!thread || thread.projectId !== project)) ||
        (project && project !== CHAT_SCOPE && !store.state.projects[project])
      )
        return fail("target");
      setNavigation(undefined);
      // 照合待ちの間に追加された添付には、移動開始時の確認を流用しない。
      const { confirmed } = job.selected;
      if (
        attachmentsToDiscard(target, request).some((entry) => !confirmed.has(entry)) &&
        !confirmDiscard()
      )
        return;
      if (project && threadId) {
        // 同じ会話の再選択で、未読込時の既定スレッドに一時的に切り替えない。
        if (project === store.state.projectId && threadId === store.state.selectedThreadId)
          store.selectThread(threadId);
        else store.selectProjectThread(project, threadId);
      } else if (project && project !== store.state.projectId) store.selectProject(project);
      setManagerOpen(false);
    });

    function canDiscardInput(id: string) {
      return (
        !runtimes.get(id)?.hasVolatileInput() ||
        window.confirm(
          tr(
            "Discard unsent attachments, Worker form input, surface changes, draft answers and rule drafts on {p0}?",
            {
              p0: label(id),
            },
          ),
        )
      );
    }

    async function upsertHost(input: UpsertDesktopHostInput): Promise<DesktopHostMutationResult> {
      const validated = validateUpsertDesktopHostInput(input);
      if (!validated.ok) return { ok: false, code: "invalid_host", message: validated.error };
      const { id, transport } = validated.value;
      if (id && changesDestination(id, transport) && !canDiscardInput(id))
        return { ok: false, message: tr("Cancelled") };
      const result = await bridge.upsertHost(input);
      if (result.snapshot) receive(result.snapshot);
      return result;
    }

    async function change(
      action: "removeHost" | "disconnectHost",
      id: string,
    ): Promise<DesktopHostMutationResult> {
      const target = runtimes.get(id);
      if (!canDiscardInput(id)) return { ok: false, message: tr("Cancelled") };
      target?.ws.flushSurfaceDrafts();
      if (action === "removeHost") removing.add(id);
      try {
        const result = await bridge[action](id);
        if (!result.ok || stopped) return result;
        if (action === "removeHost") {
          const persistence = target?.persistence ?? runtimes.get(LOCAL)?.persistence;
          drop(id);
          persistence?.clearHost(id);
        }
        if (result.snapshot) receive(result.snapshot);
        return result;
      } finally {
        removing.delete(id);
        if (!connection(id)) drop(id);
      }
    }

    const hasUnsaved = createMemo(
      () => snapshot() && connections().some((c) => runtimes.get(c.hostId)?.hasUnsaved()),
    );
    createEffect(() => {
      const dirty = hasUnsaved();
      if (dirty !== undefined) reportDesktopUnsavedDraftState(dirty);
    });
    const unsubscribe = bridge.onHostsChanged(receive);
    const closeManager = bridge.onOpenHostsManager(() => setManagerOpen(true));
    const stopNavigation = bridge.onNavigate?.(navigate);
    void bridge.getHosts().then(receive, () => {
      if (!stopped && !untrack(snapshot)) setProblem("unavailable");
    });
    onCleanup(() => {
      stopped = true;
      unsubscribe();
      closeManager();
      stopNavigation?.();
      for (const id of runtimes.keys()) drop(id);
      releaseSharedShikiResources({ clearCache: true });
    });
    return {
      dispose,
      snapshot,
      activeRuntime,
      activeId,
      multiple,
      label,
      currentLabel,
      otherHosts,
      connection,
      status,
      duplicateOf,
      verified,
      navigate,
      problem,
      clearProblem: () => setProblem(undefined),
      managerOpen,
      setManagerOpen,
      daemonStatus: (id: string) =>
        verified(id) ? (runtimes.get(id)?.store.state.daemonStatus ?? null) : null,
      runtime: (id: string) => runtimes.get(id),
      upsertHost,
      disconnectHost: (id: string) => change("disconnectHost", id),
      removeHost: (id: string) => change("removeHost", id),
    };
  }, null);
}
