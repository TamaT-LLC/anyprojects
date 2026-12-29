import {
  CHAT_SCOPE,
  type ClientFrame,
  LOCAL_WS_TOKEN_HEADER,
  newConversation,
  type PrivilegedCommandSummary,
  type ServerFrame,
  TRASH_RETENTION_MS,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildDesktopHostUiSessionKey,
  clearDesktopHostUiState,
  createVerificationHarnessTracker,
  hasActiveOrPausedMediaElements,
  loadDesktopOrSessionUiState,
  mergeInitialUiSession,
  persistUiSessionWithFallback,
  shouldDisposeMediaOnDocumentHidden,
  shouldReportDesktopUnsavedDrafts,
} from "../src/App.js";
import { createWorkspaceStore } from "../src/store.js";
import { createWorkspaceWsClient, type WebSocketLike } from "../src/ws-client.js";

class MockWebSocket implements WebSocketLike {
  readyState = 0; // CONNECTING
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  readonly sent: ClientFrame[] = [];

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data) as ClientFrame);
  }

  close(): void {
    this.readyState = 3; // CLOSED
  }

  simulateOpen(): void {
    this.readyState = 1; // OPEN
    this.onopen?.({} as Event);
  }

  simulateMessage(frame: ServerFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }

  simulateClose(): void {
    this.readyState = 3;
    this.onclose?.({} as CloseEvent);
  }
}

describe("WorkspaceWsClient", () => {
  it("返信先と依頼の終了・再開、停止済み単発監視だけを削除する条件を送る", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const socket = new MockWebSocket("ws://localhost");
    const client = createWorkspaceWsClient({
      store,
      initialProjectId: "p",
      createSocket: () => socket,
    });
    try {
      socket.simulateOpen();
      const close = client.closeWorkRequest("p", "r");
      socket.simulateMessage({
        t: "command.error",
        commandId: close.commandId,
        code: "INVALID_STATE",
        message: "blocked",
        closeBlockers: ["pr_watch:watch:run"],
      });
      expect(store.state.lastError?.message).toContain("Watching PR");
      client.reopenWorkRequest("p", "r");
      client.sendPrompt({
        projectId: "p",
        threadId: "coord",
        text: "follow up",
        targetWorkRequestId: "r",
      });
      const cleanup = client.deleteSubscription({
        projectId: "p",
        subscriptionId: "watch",
        onlyStoppedPrWatch: true,
      });
      expect(socket.sent.filter((f) => f.t === "command").map((f) => f.payload)).toMatchObject([
        { type: "CloseWorkRequest", projectId: "p", workRequestId: "r" },
        { type: "ReopenWorkRequest", projectId: "p", workRequestId: "r" },
        { type: "SendPrompt", threadId: "coord", targetWorkRequestId: "r" },
        { type: "PruneStoppedPrWatch", projectId: "p", subscriptionId: "watch" },
      ]);
      socket.simulateMessage({
        t: "command.error",
        commandId: cleanup.commandId,
        code: "UNSUPPORTED_COMMAND",
        message: "unknown",
      });
      expect(store.state.lastError?.message).toContain("Apply & Restart");
      expect(socket.sent.filter((f) => f.t === "command")).toHaveLength(4);
      client.deleteSubscription({ projectId: "p", subscriptionId: "manual" });
      expect(socket.sent.at(-1)).toMatchObject({
        t: "command",
        payload: { type: "DeleteSubscription", subscriptionId: "manual" },
      });
    } finally {
      client.disconnect();
    }
  });
  it("Antigravity の設定応答は最新の要求だけを反映しホスト離脱時に消去する", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const socket = new MockWebSocket("ws://localhost");
    const client = createWorkspaceWsClient({
      store,
      initialProjectId: "p",
      createSocket: () => socket,
    });
    try {
      socket.simulateOpen();
      const api = client.antigravityMcp;
      expect(api.request()).toBe(true);
      const frame = socket.sent.at(-1);
      if (frame?.t !== "requestAntigravityMcpStatus") throw new Error("要求なし");
      const reply = {
        t: "antigravityMcpStatus",
        status: {
          mode: "default_user",
          sourceState: "missing",
          profileState: "missing",
          sourceServers: [],
          inheritedServerNames: [],
          customConfigProtected: false,
          canUnlink: false,
        },
      } as const;
      socket.simulateMessage({ ...reply, requestId: "stale" });
      expect(api.response()).toBeUndefined();
      socket.simulateMessage({ ...reply, requestId: frame.requestId });
      expect(api.response()?.status).toEqual(reply.status);
      const count = socket.sent.length;
      expect(
        api.request({
          mode: "managed_profile",
          inheritedServerNames: Array.from({ length: 513 }, (_, i) => String(i)),
        }),
      ).toBe(false);
      expect(api.error()).toBe("limit");
      expect(socket.sent.length).toBe(count);
      expect(api.response()?.status).toEqual(reply.status);
      socket.readyState = 3;
      expect(api.request()).toBe(false);
      expect(api.error()).toBe("failed");
      socket.readyState = 1;
      client.clearEngineAuth();
      expect(api.response()?.status).toEqual(reply.status);
      client.setForeground(false);
      expect(api.response()).toBeUndefined();
      expect(api.request()).toBe(false);
    } finally {
      client.disconnect();
    }
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("Routing の実績を要求ごとに受け取り、別プロジェクトへの応答、拒否、切断では null を返す", async () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const socket = new MockWebSocket("ws://localhost");
    const client = createWorkspaceWsClient({
      store,
      initialProjectId: "p",
      createSocket: () => socket,
    });
    const request = () => {
      const result = client.requestRoutingOutcomes("p");
      const frame = socket.sent.at(-1);
      if (frame?.t !== "requestRoutingOutcomes") throw new Error("要求なし");
      expect(frame.projectId).toBe("p");
      const reply = { t: "routingOutcomes", requestId: frame.requestId, projectId: "p" } as const;
      return { result, reply };
    };
    const summary = { maxSamplesPerSlot: 50, slots: [] };
    try {
      expect(await client.requestRoutingOutcomes("p")).toBeNull();
      socket.simulateOpen();
      const first = request();
      const second = request();
      socket.simulateMessage({ ...second.reply, summary: null });
      socket.simulateMessage({ ...first.reply, summary });
      expect(await second.result).toBeNull();
      expect(await first.result).toEqual(summary);
      const other = request();
      socket.simulateMessage({ ...other.reply, projectId: "other", summary });
      expect(await other.result).toBeNull();
      const dropped = request();
      socket.simulateClose();
      expect(await dropped.result).toBeNull();
    } finally {
      client.disconnect();
    }
  });

  it("初回・再接続・復帰時は購読と直接プレビューに表示状態の通知が先行する", async () => {
    const doc = Object.assign(new EventTarget(), { hidden: false });
    vi.stubGlobal("document", doc);
    const visibility = (hidden: boolean) => {
      doc.hidden = hidden;
      doc.dispatchEvent(new Event("visibilitychange"));
    };
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const sockets: MockWebSocket[] = [];
    const projectId = "p";
    const client = createWorkspaceWsClient({
      store,
      initialProjectId: projectId,
      requireFreshMobileSnapshot: true,
      createSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    const foreground = { t: "clientPresence", foreground: true };
    const background = { t: "clientPresence", foreground: false };
    const open = { kind: "open", projectId, path: "/repo/main.ts" } as const;
    let seq = 0;
    const confirmAndOpen = async (ws: MockWebSocket) => {
      const sub = ws.sent.at(-1);
      if (sub?.t !== "subscribe") throw new Error("購読要求がありません");
      expect(ws.sent.at(-2)).toEqual(foreground);
      expect(client.isMobileWorkspaceCurrent()).toBe(false);
      ws.simulateMessage({
        t: "snapshot",
        epoch: "ep",
        seq: ++seq,
        ...(sub.requestId ? { requestId: sub.requestId } : {}),
        state: {
          projectId,
          projects: {},
          repositories: {},
          threads: {},
          turns: {},
          permissions: {},
          timeline: {},
          items: {},
          authContext: { mode: "remote", scope: "full", deviceId: "d", deviceName: "phone" },
          mediaDeliveryMode: "e2ee_chunk",
        },
      });
      expect(client.isMobileWorkspaceCurrent()).toBe(true);
      // 復帰と前後してネイティブ側から古い非表示通知が届いた場合も検証する。
      client.setClientPresence(false);
      const result = client.requestFilePreview(open);
      const frame = ws.sent.at(-1);
      if (frame?.t !== "filePreview.request") throw new Error("直接プレビュー要求がありません");
      expect(frame.action).toEqual(open);
      expect(ws.sent.at(-2)).toEqual(foreground);
      ws.simulateMessage({ t: "filePreview.revoked", id: "legacy" });
      ws.simulateMessage({
        t: "filePreview.result",
        requestId: frame.requestId,
        result: { kind: "unavailable", reason: "not_found" },
      });
      expect(await result).toEqual({ kind: "unavailable", reason: "not_found" });
    };
    try {
      const first = sockets[0];
      if (!first) throw new Error("初回接続がありません");
      first.simulateOpen();
      await confirmAndOpen(first);
      visibility(true);
      expect(await client.requestFilePreview(open)).toEqual({
        kind: "unavailable",
        reason: "forbidden",
      });
      expect(first.sent.at(-1)).toEqual(background);
      visibility(false);
      expect(await client.requestFilePreview(open)).toEqual({
        kind: "unavailable",
        reason: "forbidden",
      });
      await confirmAndOpen(first);
      client.reconnectNow();
      const second = sockets[1];
      if (!second) throw new Error("再接続がありません");
      second.simulateOpen();
      await confirmAndOpen(second);
      visibility(true);
      client.reconnectNow();
      const hidden = sockets[2];
      if (!hidden) throw new Error("非表示中の接続がありません");
      hidden.simulateOpen();
      expect(hidden.sent[0]).toEqual(background);
      visibility(false);
      await confirmAndOpen(hidden);
    } finally {
      client.dispose();
      vi.unstubAllGlobals();
    }
  });

  describe("特権コマンド再同期", () => {
    function setup(requireFreshMobileSnapshot = true) {
      const doc = Object.assign(new EventTarget(), { hidden: false });
      vi.stubGlobal("document", doc);
      const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
      const ws = new MockWebSocket("ws://localhost");
      const client = createWorkspaceWsClient({
        store,
        initialProjectId: "p",
        requireFreshMobileSnapshot,
        createSocket: () => ws,
      });
      const command: PrivilegedCommandSummary = {
        operationId: "op",
        hostId: "host",
        projectId: "p",
        threadId: "thread",
        status: "awaiting_approval",
        argv: ["/usr/bin/stat", "file"],
        cwd: "/tmp",
        reason: "確認",
        mutableInputs: [],
        requestDigest: "a".repeat(64),
        createdAt: 1,
        updatedAt: 2,
        approvalExpiresAt: Date.now() + 60000,
        commandMayHaveRun: false,
        outcome: "not_started",
      };
      const started = { ...command, status: "started" as const };
      const session = {
        ...started,
        phase: "awaiting_secret" as const,
        expiresAt: Date.now() + 60000,
      };
      let seq = 0;
      function snapshot(requestId?: string) {
        ws.simulateMessage({
          t: "snapshot",
          epoch: "ep",
          seq: ++seq,
          ...(requestId ? { requestId } : {}),
          state: {
            projectId: "p",
            projects: {},
            repositories: {},
            threads: {},
            turns: {},
            permissions: {},
            timeline: {},
            items: {},
            authContext: { mode: "remote", scope: "full", deviceId: "d", deviceName: "phone" },
            mediaDeliveryMode: "e2ee_chunk",
            privilegedCommandsSupported: true,
            privilegedCommands: [seq === 1 ? command : started],
          },
        });
      }
      function lastRequest(kind: "approve" | "resume") {
        const frame = ws.sent.at(-1);
        if (frame?.t !== "privileged.request" || frame.action.kind !== kind)
          throw new Error(`特権要求 ${kind} がありません`);
        return frame.requestId;
      }
      function succeed(requestId: string) {
        ws.simulateMessage({ t: "privileged.result", requestId, ok: true, session });
      }
      ws.simulateOpen();
      snapshot();
      function current() {
        const item = store.state.privilegedCommands.op;
        if (!item) throw new Error("特権コマンドがありません");
        return item;
      }
      expect(client.privileged.request(current(), "approve")).toBe(true);
      return { client, ws, doc, snapshot, session, started, current, lastRequest, succeed };
    }

    it.each([
      [false, "running"],
      [true, "running"],
      [false, "awaiting_secret"],
      [true, "awaiting_secret"],
    ] as const)(
      "送信後の復帰時は再照会まで再入力を許さない（モバイル %s、再照会結果 %s）",
      (mobile, phase) => {
        const { client, ws, doc, snapshot, started, session, current, lastRequest, succeed } =
          setup(mobile);
        const p = client.privileged;
        try {
          succeed(lastRequest("approve"));
          snapshot();
          succeed(lastRequest("resume"));
          expect(p.request(current(), "submit", "fixture")).toBe(true);
          doc.hidden = true;
          doc.dispatchEvent(new Event("visibilitychange"));
          if (phase === "running") {
            for (const progress of ["submitting", "running"] as const)
              ws.simulateMessage({
                t: "privileged.session",
                session: { ...started, phase: progress },
              });
          }
          doc.hidden = false;
          doc.dispatchEvent(new Event("visibilitychange"));
          if (mobile) {
            expect(p.canSend()).toBe(false);
            const sub = ws.sent.at(-1);
            if (sub?.t !== "subscribe" || !sub.requestId) throw new Error("復帰要求がありません");
            snapshot(sub.requestId);
          }
          expect(p.canSend()).toBe(true);
          expect(p.session("op")).toBeUndefined();
          expect(p.checking("op")).toBe(true);
          expect(p.request(current(), "submit", "fixture")).toBe(false);
          expect(p.request(current(), "cancel")).toBe(false);
          ws.simulateMessage({
            t: "privileged.result",
            requestId: lastRequest("resume"),
            ok: true,
            session: phase === "running" ? { ...started, phase } : session,
          });
          expect(p.checking("op")).toBe(false);
          expect(p.session("op")?.phase).toBe(phase);
          if (phase === "running") expect(p.request(current(), "submit", "fixture")).toBe(false);
          expect(
            ws.sent.filter((f) => f.t === "privileged.request" && f.action.kind === "submit"),
          ).toHaveLength(1);
        } finally {
          client.dispose();
          vi.unstubAllGlobals();
        }
      },
    );

    it.each([false, true])("再購読前の古い応答では入力待ちに戻さない（モバイル %s）", (mobile) => {
      const { client, ws, snapshot, session, started, current, lastRequest, succeed } =
        setup(mobile);
      const p = client.privileged;
      try {
        succeed(lastRequest("approve"));
        snapshot();
        const stale = lastRequest("resume");
        expect(p.session("op")).toEqual(session);
        client.resubscribe();
        expect(p.session("op")).toBeUndefined();
        expect(ws.sent.at(-1)).not.toHaveProperty("lastSeq");
        snapshot();
        const fresh = lastRequest("resume");
        expect(fresh).not.toBe(stale);
        succeed(stale);
        expect(p.canSend()).toBe(true);
        expect(p.session("op")).toBeUndefined();
        expect(p.request(current(), "submit", "fixture")).toBe(false);
        succeed(fresh);
        expect(p.session("op")).toEqual(session);
        client.setSubscription("other", []);
        expect(p.session("op")).toBeUndefined();
        client.setSubscription("p", []);
        snapshot();
        expect(p.checking("op")).toBe(true);
        const pending = lastRequest("resume");
        ws.simulateMessage({ t: "privileged.session", session });
        expect(p.session("op")).toEqual(session);
        ws.simulateMessage({ t: "privileged.session", session: { ...started, phase: "running" } });
        succeed(pending);
        expect(p.session("op")?.phase).toBe("running");
      } finally {
        client.dispose();
        vi.unstubAllGlobals();
      }
    });

    it("再購読中も許可と再開の応答を処理し、同期後にセッションを再取得する", () => {
      const { client, ws, snapshot, session, lastRequest, succeed } = setup();
      const p = client.privileged;
      try {
        expect(p.busy("op")).toBe(true);
        for (const kind of ["approve", "resume"] as const) {
          const id = lastRequest(kind);
          client.resubscribe();
          expect(client.isMobileWorkspaceCurrent()).toBe(false);
          expect(p.canSend()).toBe(false);
          ws.simulateMessage({ t: "privileged.session", session });
          succeed(id);
          expect(p.busy("op")).toBe(false);
          expect(p.session("op")).toBeUndefined();
          snapshot();
          expect(p.canSend()).toBe(true);
          expect(lastRequest("resume")).not.toBe(id);
        }
        succeed(lastRequest("resume"));
        expect(p.session("op")).toEqual(session);
      } finally {
        client.dispose();
        vi.unstubAllGlobals();
      }
    });

    it("送信中の非表示で残った失敗表示を前面復帰後の再開成功で消す", () => {
      const { client, ws, doc, snapshot, session, lastRequest, succeed } = setup();
      const p = client.privileged;
      try {
        doc.hidden = true;
        doc.dispatchEvent(new Event("visibilitychange"));
        expect(p.failed("op")).toBe(true);
        doc.hidden = false;
        doc.dispatchEvent(new Event("visibilitychange"));
        const sub = ws.sent.at(-1);
        if (sub?.t !== "subscribe" || !sub.requestId)
          throw new Error("復帰時の購読要求がありません");
        snapshot(sub.requestId);
        expect(p.failed("op")).toBe(true);
        succeed(lastRequest("resume"));
        expect(p.session("op")).toEqual(session);
        expect(p.failed("op")).toBe(false);
      } finally {
        client.dispose();
        vi.unstubAllGlobals();
      }
    });
  });

  it("holds mobile writes until a new snapshot after socket open and foreground resume", () => {
    const visibility = new EventTarget();
    const doc = Object.assign(visibility, { hidden: false });
    vi.stubGlobal("document", doc);
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const sockets: MockWebSocket[] = [];
    const client = createWorkspaceWsClient({
      store,
      initialProjectId: CHAT_SCOPE,
      requireFreshMobileSnapshot: true,
      createSocket: (url) => {
        const socket = new MockWebSocket(url);
        sockets.push(socket);
        return socket;
      },
    });
    const snapshot = (projectId: string, seq: number, requestId?: string): ServerFrame => ({
      t: "snapshot",
      ...(requestId !== undefined ? { requestId } : {}),
      epoch: "ep",
      seq,
      state: {
        projectId,
        projects: {},
        repositories: {},
        threads: {},
        turns: {},
        permissions: {},
        timeline: {},
        items: {},
      },
    });
    const permission = {
      projectId: CHAT_SCOPE,
      permissionId: "approval-1",
      decision: "approved" as const,
    };
    try {
      const first = sockets[0];
      if (!first) throw new Error("Expected the initial connection");
      first.simulateOpen();
      expect(client.status()).toBe("connected");
      expect(client.isMobileWorkspaceCurrent()).toBe(false);
      expect(client.resolvePermission(permission).sent).toBe(false);
      expect(
        client.batchResolvePermissions({
          projectId: CHAT_SCOPE,
          permissionIds: ["approval-1"],
          decision: "approved",
        }).sent,
      ).toBe(false);
      expect(
        client.resolveDecision({
          projectId: CHAT_SCOPE,
          decisionId: "decision-1",
          optionId: "approve",
        }).sent,
      ).toBe(false);
      expect(first.sent).toEqual([
        { t: "clientPresence", foreground: true },
        { t: "subscribe", projectId: CHAT_SCOPE, liveThreads: [] },
      ]);
      first.simulateMessage(snapshot(CHAT_SCOPE, 1));
      expect(client.isMobileWorkspaceCurrent()).toBe(true);
      expect(client.mobileLastConfirmedAt()).toBeTypeOf("number");
      expect(client.resolvePermission(permission).sent).toBe(true);
      expect(
        client.sendPrompt({ projectId: CHAT_SCOPE, threadId: "chat-1", text: "once" }).sent,
      ).toBe(true);

      // Foreground resume on a healthy open socket sends a full snapshot probe on the SAME socket
      // instead of tearing down the connection, while keeping writes held until the matching snapshot arrives.
      doc.hidden = true;
      visibility.dispatchEvent(new Event("visibilitychange"));
      first.simulateMessage(snapshot(CHAT_SCOPE, 2));
      expect(client.isMobileWorkspaceCurrent()).toBe(false);
      const sentBeforeResume = first.sent.length;
      doc.hidden = false;
      visibility.dispatchEvent(new Event("visibilitychange"));
      expect(sockets).toHaveLength(1);
      expect(client.isMobileWorkspaceCurrent()).toBe(false);
      const resumeSubscribe = first.sent.at(-1);
      expect(resumeSubscribe?.t).toBe("subscribe");
      if (resumeSubscribe?.t !== "subscribe" || !resumeSubscribe.requestId) {
        throw new Error("Expected foreground resume subscribe frame with requestId");
      }
      expect(resumeSubscribe.epoch).toBeUndefined();
      expect(resumeSubscribe.lastSeq).toBeUndefined();
      // Duplicate visible events coalesce without sending duplicate probes
      visibility.dispatchEvent(new Event("visibilitychange"));
      expect(first.sent.slice(sentBeforeResume)).toEqual([
        { t: "clientPresence", foreground: true },
        resumeSubscribe,
        { t: "clientPresence", foreground: true },
      ]);

      // Unrelated project, mismatched requestId, or synchronous pre-resume snapshot must NOT lift barrier
      first.simulateMessage(snapshot("other", 3, resumeSubscribe.requestId));
      expect(client.isMobileWorkspaceCurrent()).toBe(false);
      first.simulateMessage(snapshot(CHAT_SCOPE, 2, "stale-request-id"));
      expect(client.isMobileWorkspaceCurrent()).toBe(false);
      first.simulateMessage(snapshot(CHAT_SCOPE, 2));
      expect(client.isMobileWorkspaceCurrent()).toBe(false);
      expect(
        client.sendPrompt({ projectId: CHAT_SCOPE, threadId: "chat-1", text: "not sent" }).sent,
      ).toBe(false);
      expect(store.state.seq).toBe(2);

      // Matching snapshot on the existing socket lifts the barrier with zero disconnect
      first.simulateMessage(snapshot(CHAT_SCOPE, 3, resumeSubscribe.requestId));
      expect(client.isMobileWorkspaceCurrent()).toBe(true);
      expect(sockets).toHaveLength(1);
      expect(first.sent.slice(sentBeforeResume).some((frame) => frame.t === "command")).toBe(false);

      client.setSubscription("different", []);
      expect(client.isMobileWorkspaceCurrent()).toBe(false);
      expect(client.mobileLastConfirmedAt()).toBeNull();
      first.simulateMessage(snapshot(CHAT_SCOPE, 4));
      expect(client.isMobileWorkspaceCurrent()).toBe(false);
      first.simulateMessage(snapshot("different", 4));
      expect(client.isMobileWorkspaceCurrent()).toBe(true);
    } finally {
      client.dispose();
      vi.unstubAllGlobals();
    }
  });

  it("falls back to reconnectNow when foreground snapshot verification times out, and supports legacy 0.1.0 snapshots without requestId", async () => {
    vi.useFakeTimers();
    const visibility = new EventTarget();
    const doc = Object.assign(visibility, { hidden: false });
    vi.stubGlobal("document", doc);
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const sockets: MockWebSocket[] = [];
    const client = createWorkspaceWsClient({
      store,
      initialProjectId: CHAT_SCOPE,
      requireFreshMobileSnapshot: true,
      resumeVerifyTimeoutMs: 1_500,
      createSocket: (url) => {
        const socket = new MockWebSocket(url);
        sockets.push(socket);
        return socket;
      },
    });
    const snapshot = (projectId: string, seq: number, requestId?: string): ServerFrame => ({
      t: "snapshot",
      ...(requestId !== undefined ? { requestId } : {}),
      epoch: "ep",
      seq,
      state: {
        projectId,
        projects: {},
        repositories: {},
        threads: {},
        turns: {},
        permissions: {},
        timeline: {},
        items: {},
      },
    });
    try {
      const s0 = sockets[0];
      if (!s0) throw new Error("Expected initial socket");
      s0.simulateOpen();
      s0.simulateMessage(snapshot(CHAT_SCOPE, 1));
      expect(client.isMobileWorkspaceCurrent()).toBe(true);

      // Case 1: Dead/suspended socket stays silent -> watchdog triggers reconnectNow()
      doc.hidden = true;
      visibility.dispatchEvent(new Event("visibilitychange"));
      doc.hidden = false;
      visibility.dispatchEvent(new Event("visibilitychange"));
      expect(sockets).toHaveLength(1);
      expect(client.isMobileWorkspaceCurrent()).toBe(false);

      vi.advanceTimersByTime(1_499);
      expect(sockets).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(sockets).toHaveLength(2);
      const s1 = sockets[1];
      if (!s1) throw new Error("Expected watchdog reconnect socket");
      s1.simulateOpen();
      s1.simulateMessage(snapshot(CHAT_SCOPE, 2));
      expect(client.isMobileWorkspaceCurrent()).toBe(true);

      // Case 2: Legacy 0.1.0 daemon replies asynchronously without requestId -> lifts barrier
      doc.hidden = true;
      visibility.dispatchEvent(new Event("visibilitychange"));
      doc.hidden = false;
      visibility.dispatchEvent(new Event("visibilitychange"));
      expect(sockets).toHaveLength(2);
      // Flush microtask so async legacy snapshot is eligible
      await Promise.resolve();
      s1.simulateMessage(snapshot(CHAT_SCOPE, 3));
      expect(client.isMobileWorkspaceCurrent()).toBe(true);
      // Watchdog must have been cancelled
      vi.advanceTimersByTime(5_000);
      expect(sockets).toHaveLength(2);

      // Case 3: Foreground return while in backoff reconnecting cancels sleep immediately
      s1.simulateClose();
      expect(client.status()).toBe("reconnecting");
      doc.hidden = true;
      visibility.dispatchEvent(new Event("visibilitychange"));
      doc.hidden = false;
      visibility.dispatchEvent(new Event("visibilitychange"));
      expect(sockets).toHaveLength(3);
    } finally {
      client.dispose();
      vi.unstubAllGlobals();
    }
  });

  const artifact = {
    kind: "htmlArtifact",
    id: "a",
    projectId: "p",
    threadId: "w",
    turnId: "t",
    ordinal: 2,
    title: "図",
    sha256: "a".repeat(64),
    createdAt: 1,
    untrusted: true,
    byteLength: 10,
  } as const;
  const html = "<b>図</b>";

  it.each(["切断", "購読変更"])(
    "HTML は4件ずつ順に送信し、%sで送信中と待機中の両方を破棄する",
    async (reason) => {
      const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
      const socket = new MockWebSocket("ws://localhost/ws");
      const client = createWorkspaceWsClient({
        store,
        initialProjectId: "p",
        createSocket: () => socket,
      });
      const requests = () => socket.sent.filter((f) => f.t === "requestHtmlArtifact");
      const items = Array.from({ length: 12 }, (_, i) => ({ ...artifact, id: `a-${i}` }));
      try {
        socket.simulateOpen();
        const results = Promise.allSettled(items.map((item) => client.requestHtmlArtifact(item)));
        for (const [i, item] of items.entries()) {
          const sent = requests();
          expect(sent).toHaveLength(Math.min(items.length, i + 4));
          const frame = sent[i];
          if (!frame) throw new Error("HTML 要求がありません");
          expect(frame.artifactId).toBe(item.id);
          const requestId = frame.requestId;
          socket.simulateMessage(
            i === 1
              ? { t: "htmlArtifact", requestId, ok: false, code: "BUSY" }
              : { t: "htmlArtifact", requestId, ok: true, artifact: item, html },
          );
          await Promise.resolve();
        }
        const settled = await results;
        expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(11);
        expect(settled[1]).toMatchObject({
          status: "rejected",
          reason: new Error("HTML の読み取りが混み合っています"),
        });
        const pending = Promise.allSettled(items.map((item) => client.requestHtmlArtifact(item)));
        if (reason === "切断") socket.simulateClose();
        else client.setSubscription("other", []);
        expect((await pending).every((r) => r.status === "rejected")).toBe(true);
        expect(requests()).toHaveLength(16);
      } finally {
        client.dispose();
      }
    },
  );

  it("HTML のデルタにはメタデータのみを保持し、要求と異なる応答や購読変更時は本文を破棄する", async () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const socket = new MockWebSocket("ws://localhost/ws");
    const client = createWorkspaceWsClient({
      store,
      initialProjectId: "p",
      createSocket: () => socket,
    });
    function request() {
      const pending = client.requestHtmlArtifact(artifact);
      const frame = socket.sent.at(-1);
      if (frame?.t !== "requestHtmlArtifact") throw new Error("要求がありません");
      expect(frame).toMatchObject({ projectId: "p", threadId: "w", artifactId: "a" });
      return { pending, requestId: frame.requestId };
    }
    try {
      socket.simulateOpen();
      socket.simulateMessage({
        t: "snapshot",
        epoch: "e",
        seq: 1,
        state: {
          projectId: "p",
          projects: {},
          repositories: {},
          threads: {},
          turns: {},
          permissions: {},
          timeline: { w: [] },
          items: {},
        },
      });
      socket.simulateMessage({
        t: "delta",
        prevSeq: 1,
        seq: 2,
        ops: [{ op: "htmlArtifact.presented", item: artifact }],
      });
      expect(store.state.timeline.w).toEqual(["a"]);
      expect(store.state.items.a).toEqual(artifact);
      const first = request();
      socket.simulateMessage({
        t: "htmlArtifact",
        requestId: first.requestId,
        ok: true,
        artifact,
        html,
      });
      await expect(first.pending).resolves.toEqual(html);
      expect(JSON.stringify(store.state)).not.toContain(html);
      const wrong = request();
      socket.simulateMessage({
        t: "htmlArtifact",
        requestId: wrong.requestId,
        ok: true,
        artifact: { ...artifact, threadId: "other" },
        html,
      });
      await expect(wrong.pending).rejects.toThrow();
      const stale = request();
      client.setSubscription("other", []);
      await expect(stale.pending).rejects.toThrow();
    } finally {
      client.dispose();
    }
  });

  it("同一エンジンのモデル取得を要求ごとに処理し、切断時に待機を終える", async () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const socket = new MockWebSocket("ws://localhost/ws");
    const client = createWorkspaceWsClient({ store, createSocket: () => socket });
    const requestId = () => {
      const frame = socket.sent.at(-1);
      if (frame?.t !== "requestModelCatalog") throw new Error("モデル一覧の要求がありません");
      return frame.requestId;
    };
    try {
      socket.simulateOpen();
      const past = client.loadModels("codex", "a");
      const oldId = requestId();
      const other = client.loadModels("grok");
      const latest = client.loadModels("codex", "b", true);
      const id = requestId();
      expect(socket.sent.at(-1)).toMatchObject({
        threadId: "b",
        engine: "codex",
        forceRefresh: true,
      });
      socket.simulateMessage({
        t: "modelCatalog",
        requestId: oldId,
        catalog: { codex: { models: [] } },
      });
      expect(await past).toEqual({ codex: { models: [] } });
      const codex = { models: [{ id: "m", label: "M" }] };
      socket.simulateMessage({ t: "modelCatalog", requestId: id, catalog: { codex } });
      expect(await latest).toEqual({ codex });
      const change = client.switchEngine({
        threadId: "b",
        projectId: "p",
        engine: "codex",
        model: "m",
      });
      expect(store.state.pendingCommands[change.commandId]).toBeDefined();
      socket.simulateClose();
      expect(await other).toEqual({ grok: { models: [], fetchFailed: true } });
      expect(store.state.pendingCommands[change.commandId]).toBeUndefined();
    } finally {
      client.dispose();
    }
  });

  it("loads command and skill catalog via requestCommandCatalog and resolves empty on disconnect or forbidden scope", async () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const socket = new MockWebSocket("ws://localhost/ws");
    const client = createWorkspaceWsClient({ store, createSocket: () => socket });
    try {
      socket.simulateOpen();
      const pending = client.loadCommands("claude", "th-1");
      const frame = socket.sent.at(-1);
      expect(frame).toMatchObject({
        t: "requestCommandCatalog",
        engine: "claude",
        threadId: "th-1",
      });
      if (frame?.t !== "requestCommandCatalog") {
        throw new Error("Expected requestCommandCatalog frame");
      }
      const catalog = {
        claude: {
          commands: [
            {
              name: "create-pr",
              trigger: "/create-pr",
              kind: "skill" as const,
              source: "user" as const,
              description: "Create PR",
            },
          ],
        },
      };
      socket.simulateMessage({ t: "commandCatalog", requestId: frame.requestId, catalog });
      expect(await pending).toEqual(catalog);

      const inflight = client.loadCommands("codex");
      socket.simulateClose();
      expect(await inflight).toEqual({});
    } finally {
      client.dispose();
    }
  });

  it("初回の応答をデルタより後に受けても、新しいチャットと移動の完了を一度ずつ通知する", () => {
    const settled = vi.fn();
    const store = createWorkspaceStore({
      resubscribe: vi.fn(),
      requestBody: vi.fn(),
      onCommandSettled: settled,
    });
    store.newChat();
    const socket = new MockWebSocket("ws://127.0.0.1:43120/ws");
    const client = createWorkspaceWsClient({
      store,
      initialProjectId: CHAT_SCOPE,
      createSocket: () => socket,
    });
    try {
      socket.simulateOpen();
      expect(socket.sent.at(-1)).toMatchObject({
        t: "subscribe",
        projectId: CHAT_SCOPE,
        liveThreads: [],
      });
      const first = client.sendChatCommand({
        type: "StartChat",
        threadId: "c",
        text: "hello",
        userMessageId: "u",
      });
      socket.simulateMessage({
        t: "delta",
        prevSeq: 0,
        seq: 1,
        ops: [
          {
            op: "thread.upserted",
            thread: newConversation(
              {
                id: "c",
                projectId: CHAT_SCOPE,
                role: "chat",
                title: "hello",
                preferredEngine: "claude",
              },
              1,
            ),
          },
        ],
      });
      expect(store.state.selectedThreadId).toBeNull();
      expect(store.state.composingChat).toBe(true);
      expect(store.state.threads.c).toMatchObject({ id: "c", projectId: CHAT_SCOPE, role: "chat" });
      socket.simulateMessage({ t: "command.ack", commandId: first.commandId, ok: true, seq: 1 });
      store.selectThread("c");
      expect(store.state.composingChat).toBe(false);
      const move = client.sendChatCommand({
        type: "MoveChat",
        projectId: CHAT_SCOPE,
        threadId: "c",
        destination: { kind: "project", projectId: "a" },
      });
      for (let i = 0; i < 2; i++)
        socket.simulateMessage({ t: "command.ack", commandId: move.commandId, ok: true, seq: 2 });
      expect(settled.mock.calls).toEqual([
        [first.commandId, true],
        [move.commandId, true],
      ]);
      expect(store.state.pendingCommands).toEqual({});
    } finally {
      client.dispose();
    }
  });

  it.each([true, false])(
    "再接続直後のチャット操作は新しい epoch の受信後も応答で確定する (成功=%s)",
    (ok) => {
      const settled = vi.fn();
      const store = createWorkspaceStore({
        resubscribe: vi.fn(),
        requestBody: vi.fn(),
        onCommandSettled: settled,
      });
      store.newChat();
      const prev = new MockWebSocket("ws://localhost/ws");
      const current = new MockWebSocket(prev.url);
      const client = createWorkspaceWsClient({
        store,
        initialProjectId: CHAT_SCOPE,
        createSocket: () => (prev.readyState === 0 ? prev : current),
      });
      const snapshot = (epoch: string): ServerFrame => ({
        t: "snapshot",
        epoch,
        seq: 0,
        state: {
          projectId: CHAT_SCOPE,
          projects: {},
          repositories: {},
          threads: {},
          turns: {},
          permissions: {},
          timeline: {},
          items: {},
        },
      });
      try {
        prev.simulateOpen();
        prev.simulateMessage(snapshot("old"));
        store.trackPendingCommand({ commandId: "stale", type: "SendPrompt" });
        client.connect();
        current.simulateOpen();
        const start = client.sendChatCommand({
          type: "StartChat",
          threadId: "c",
          userMessageId: "m",
          text: "新規の相談",
        });
        const move = client.sendChatCommand({
          type: "MoveChat",
          projectId: "project",
          threadId: "existing",
          destination: { kind: "unfiled" },
        });
        current.simulateMessage(snapshot("new"));
        expect(store.state.epoch).toBe("new");
        expect(store.state.pendingCommands.stale).toBeUndefined();
        expect(store.state.composingChat).toBe(true);
        expect(store.state.selectedThreadId).toBeNull();
        expect(settled).not.toHaveBeenCalled();
        for (const { commandId } of [start, move]) {
          expect(store.state.pendingCommands[commandId]).toBeDefined();
          current.simulateMessage(
            ok
              ? { t: "command.ack", commandId, ok: true, seq: 1 }
              : { t: "command.error", commandId, code: "INVALID_STATE", message: "Rejected" },
          );
        }
        expect(settled.mock.calls).toEqual([
          [start.commandId, ok],
          [move.commandId, ok],
        ]);
        expect(store.state.pendingCommands).toEqual({});
        expect(current.sent.map((f) => f.t)).toEqual(["subscribe", "command", "command"]);
      } finally {
        client.dispose();
      }
    },
  );

  it("削除先の購読へ移動し、再接続時の一覧で他の購読先の古い項目を消す", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const socket = new MockWebSocket("ws://localhost/ws");
    const client = createWorkspaceWsClient({
      store,
      initialProjectId: "p",
      createSocket: () => socket,
    });
    const chat = newConversation(
      { id: "c", projectId: "p", title: "メモ", preferredEngine: "codex", role: "chat" },
      1,
    );
    const frame = {
      t: "snapshot",
      epoch: "ep",
      seq: 1,
      state: {
        projectId: "p",
        projects: {},
        repositories: {},
        threads: { c: chat },
        turns: {},
        timeline: {},
        items: {},
        permissions: {},
      },
    } as const;
    const hidden = {
      t: "snapshot",
      epoch: "ep",
      seq: 4,
      redirectedFrom: "p",
      state: {
        ...frame.state,
        projectId: CHAT_SCOPE,
        threads: {},
        libraryItems: [
          {
            projectId: "p",
            name: "調査",
            target: { kind: "project" },
            library: { status: "archived", version: 1, changedAt: 1 },
          },
        ],
      },
    } as const;
    try {
      socket.simulateOpen();
      socket.simulateMessage(frame);
      expect(store.state.selectedThreadId).toBe("c");
      socket.simulateMessage(hidden);
      expect(store.state.projectId).toBe(CHAT_SCOPE);
      expect(store.state.composingChat).toBe(true);
      expect(store.state.selectedThreadId).toBeNull();
      expect(store.state.libraryItems).toHaveLength(1);
      expect(store.state.threadSummaries.c).toBeUndefined();
      client.resubscribe();
      expect(socket.sent.at(-1)).toMatchObject({ projectId: CHAT_SCOPE, liveThreads: [] });
      const summary = { ...chat, pendingPermissionCount: 0, conflictCount: 0 };
      socket.simulateMessage({
        t: "threadSummaries",
        summaries: [summary],
        libraryItems: [],
        projects: [],
      });
      expect(store.state.libraryItems).toEqual([]);
      expect(store.state.threadSummaries.c).toBeDefined();
      socket.simulateMessage({
        t: "threadSummaries",
        summaries: [],
        libraryItems: hidden.state.libraryItems,
        projects: [],
      });
      expect(store.state.threadSummaries.c).toBeUndefined();
      expect(store.state.seq).toBe(4);
      client.setSubscription("q", []);
      socket.simulateMessage({ ...hidden, seq: 5 });
      expect(store.state.seq).toBe(4);
    } finally {
      client.dispose();
      store.dispose();
    }
  });

  it("表示中のチャットを隠したら新規チャットに戻り、復元しても入力先が変わらない", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const chat = newConversation(
      { id: "c", projectId: "p", title: "メモ", preferredEngine: "codex", role: "chat" },
      1,
    );
    const other = { ...chat, id: "other", title: "別の会話" };
    const active = {
      projectId: "p",
      projects: {},
      repositories: {},
      threads: { c: chat, other },
      turns: {},
      timeline: {},
      items: {},
      permissions: {},
      libraryItems: [],
    };
    const snapshot = { t: "snapshot", epoch: "ep", seq: 1, state: active } as const;
    try {
      store.applyFrame(snapshot);
      store.selectThread("c");
      store.applyFrame({
        ...snapshot,
        seq: 2,
        state: {
          ...active,
          threads: { other },
          libraryItems: [
            {
              projectId: "p",
              name: chat.title,
              target: { kind: "chat", threadId: "c" },
              library: { status: "archived", changedAt: 2, version: 1 },
            },
          ],
        },
      });
      expect(store.state.composingChat).toBe(true);
      expect(store.state.selectedThreadId).toBeNull();
      expect(store.state.threadSummaries.c).toBeUndefined();
      store.applyFrame({ ...snapshot, seq: 3 });
      expect(store.state.composingChat).toBe(true);
      expect(store.state.selectedThreadId).toBeNull();
      expect(store.state.threadSummaries.c).toBeDefined();
    } finally {
      store.dispose();
    }
  });

  it("画面を開いたまま30日経過しても期限切れの行を外し、復元した項目に古いタイマーが干渉しない", () => {
    vi.useFakeTimers();
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const item = {
      projectId: "p",
      name: "調査",
      target: { kind: "project" },
      library: { status: "trashed", version: 1, changedAt: Date.now() },
    } as const;
    const archive = {
      ...item,
      projectId: "other",
      library: { ...item.library, status: "archived" as const },
    };
    try {
      store.applyFrame({ t: "threadSummaries", summaries: [], libraryItems: [item, archive] });
      vi.advanceTimersByTime(TRASH_RETENTION_MS - 1);
      expect(store.state.libraryItems).toHaveLength(2);
      vi.advanceTimersByTime(1);
      expect(store.state.libraryItems).toEqual([archive]);
      store.applyFrame({ t: "threadSummaries", summaries: [], libraryItems: [item] });
      expect(store.state.libraryItems).toHaveLength(0);
      const fresh = { ...item, library: { ...item.library, changedAt: Date.now() } };
      store.applyFrame({ t: "threadSummaries", summaries: [], libraryItems: [fresh] });
      store.applyFrame({ t: "threadSummaries", summaries: [], libraryItems: [] });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      store.dispose();
    }
  });

  it("初回送信や移動・削除の確定前に切断しても操作を解放し、再接続で自動再送しない", () => {
    vi.useFakeTimers();
    const settled = vi.fn();
    const store = createWorkspaceStore({
      resubscribe: vi.fn(),
      requestBody: vi.fn(),
      onCommandSettled: settled,
    });
    store.newChat();
    const sockets: MockWebSocket[] = [];
    const client = createWorkspaceWsClient({
      store,
      initialProjectId: CHAT_SCOPE,
      createSocket: (url) => {
        const socket = new MockWebSocket(url);
        sockets.push(socket);
        return socket;
      },
    });
    try {
      sockets[0]?.simulateOpen();
      const first = client.sendChatCommand({
        type: "StartChat",
        threadId: "c",
        text: "message",
        userMessageId: "u",
      });
      const trash = client.sendChatCommand({
        type: "ManageLibraryItem",
        target: { kind: "project" },
        action: { kind: "trash", chats: "keep" },
        projectId: "a",
        expectedVersion: 0,
      });
      sockets[0]?.simulateClose();
      expect(store.state.pendingCommands).toEqual({});
      expect(store.state.composingChat).toBe(true);
      expect(store.state.lastError?.code).toBe("CONNECTION_LOST");
      vi.runOnlyPendingTimers();
      sockets[1]?.simulateOpen();
      expect(sockets[1]?.sent.map((f) => f.t)).toEqual(["subscribe"]);
      const move = client.sendChatCommand({
        type: "MoveChat",
        threadId: "c",
        projectId: CHAT_SCOPE,
        destination: { kind: "project", projectId: "a" },
      });
      client.disconnect();
      expect(settled.mock.calls).toEqual([
        [first.commandId, false],
        [trash.commandId, false],
        [move.commandId, false],
      ]);
      expect(store.state.pendingCommands).toEqual({});
    } finally {
      client.dispose();
    }
  });

  it.each(["close", "connect", "switchEndpoint", "disconnect"] as const)(
    "%s で旧接続の送信ロックを外し、同一 epoch の snapshot で到達を判定する",
    (route) => {
      vi.useFakeTimers();
      const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
      const sockets: MockWebSocket[] = [];
      const client = createWorkspaceWsClient({
        store,
        initialProjectId: "p",
        createSocket: (url) => {
          const socket = new MockWebSocket(url);
          sockets.push(socket);
          return socket;
        },
      });
      const thread = newConversation(
        { id: "c", projectId: "p", role: "chat", title: "c", preferredEngine: "claude" },
        1,
      );
      const snapshot = (messageId?: string): ServerFrame => ({
        t: "snapshot",
        epoch: "same",
        seq: 1,
        state: {
          projectId: "p",
          projects: {},
          repositories: {},
          threads: { c: thread },
          turns: {},
          permissions: {},
          timeline: { c: messageId ? [messageId] : [] },
          items: messageId
            ? {
                [messageId]: {
                  kind: "message",
                  id: messageId,
                  threadId: "c",
                  turnId: "t",
                  role: "user",
                  status: "complete",
                  text: "hello",
                },
              }
            : {},
        },
      });
      const drop = () => {
        if (route === "close") {
          sockets.at(-1)?.simulateClose();
          vi.runOnlyPendingTimers();
        } else if (route === "switchEndpoint") {
          client.switchEndpoint({ url: "ws://127.0.0.1:43121/ws" });
        } else {
          if (route === "disconnect") client.disconnect();
          client.connect();
        }
        sockets.at(-1)?.simulateOpen();
      };
      const subscribeFrame = () => {
        const frame = sockets.at(-1)?.sent.find((sent) => sent.t === "subscribe");
        if (frame?.t !== "subscribe") throw new Error("購読フレームなし");
        return frame;
      };
      try {
        sockets[0]?.simulateOpen();
        sockets[0]?.simulateMessage(snapshot());
        for (const delivered of [true, false]) {
          client.beginDaemonDrain();
          const sent = client.sendPrompt({ projectId: "p", threadId: "c", text: "hello" });
          expect(Object.keys(store.state.pendingCommands)).toHaveLength(2);
          // snapshot を受け取る前に再び切れても、全量の要求を続ける。
          for (let i = 0; i < 2; i++) {
            drop();
            expect(subscribeFrame().lastSeq).toBeUndefined();
          }
          expect(store.state.pendingCommands).toEqual({});
          // 到達が分かるまではメッセージを残し、失敗とも表示しない。
          expect(store.state.items[sent.userMessageId]).toBeDefined();
          expect(store.state.lastError).toBeNull();
          sockets.at(-1)?.simulateMessage(snapshot(delivered ? sent.userMessageId : undefined));
          expect(store.state.pendingCommands).toEqual({});
          expect(!!store.state.items[sent.userMessageId]).toBe(delivered);
          expect(store.state.lastError?.code).toBe(delivered ? undefined : "CONNECTION_LOST");
          expect(sockets.at(-1)?.sent.some((frame) => frame.t === "command")).toBe(false);
          // 解放対象のない切断は、従来どおり差分で追いつく。
          drop();
          expect(subscribeFrame()).toMatchObject({ epoch: "same", lastSeq: 1 });
        }
      } finally {
        client.dispose();
      }
    },
  );

  it("Worker の個別・一括移動と完全削除をそれぞれ一度送信し応答を待つ", () => {
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const socket = new MockWebSocket("ws://127.0.0.1:43120/ws");
    const client = createWorkspaceWsClient({ store, createSocket: () => socket });
    try {
      socket.simulateOpen();
      const item = {
        type: "ManageLibraryItem",
        projectId: "a",
        target: { kind: "worker", threadId: "w" },
      } as const;
      for (const payload of [
        { ...item, action: { kind: "trash" }, expectedVersion: 0 },
        { type: "TrashArchivedWorkers", projectId: "a", workerThreadIds: ["x", "y"] },
        { type: "TrashPastArenas", projectId: "a", arenaGroupIds: ["a1", "a2"] },
        {
          ...item,
          target: { kind: "arena", arenaGroupId: "a1" },
          action: { kind: "restore" },
          expectedVersion: 1,
        },
        { ...item, action: { kind: "delete" }, expectedVersion: 1 },
      ] as const) {
        const { commandId } = client.sendChatCommand(payload);
        expect(socket.sent.at(-1)).toMatchObject({ t: "command", commandId, payload });
        expect(store.state.pendingCommands[commandId]?.type).toBe(payload.type);
        socket.simulateMessage({ t: "command.ack", commandId, ok: true, seq: 1 });
        expect(store.state.pendingCommands[commandId]).toBeUndefined();
      }
    } finally {
      client.dispose();
    }
  });
  it("未接続の作成、接続の完了通知、対象の明示と切断を同期する", () => {
    const settled = vi.fn();
    const store = createWorkspaceStore({
      resubscribe: vi.fn(),
      requestBody: vi.fn(),
      onCommandSettled: settled,
    });
    const socket = new MockWebSocket("ws://127.0.0.1:43120/ws");
    const client = createWorkspaceWsClient({ store, createSocket: () => socket });
    try {
      socket.simulateOpen();
      const { projectId, primaryThreadId } = client.createProject({ name: "Research" });
      const created = socket.sent.at(-1);
      expect(created).toMatchObject({
        t: "command",
        payload: { type: "CreateProject", name: "Research" },
      });
      if (created?.t !== "command") throw new Error("Missing command");
      expect(created.payload).not.toHaveProperty("repoId");
      expect(created.payload).not.toHaveProperty("rootPath");
      const connected = client.changeRepository({
        type: "AttachRepository",
        projectId,
        rootPath: "/repo",
      });
      const repo = {
        id: "a",
        projectId,
        isPrimary: true,
        rootPath: "/repo",
        defaultBaseBranch: "main",
      };
      socket.simulateMessage({
        t: "delta",
        prevSeq: 0,
        seq: 1,
        ops: [{ op: "repositories.changed", projectId, repositories: [repo] }],
      });
      expect(store.state.repositories.a).toEqual(repo);
      socket.simulateMessage({
        t: "command.ack",
        commandId: connected.commandId,
        seq: 1,
        ok: true,
      });
      expect(settled).toHaveBeenCalledWith(connected.commandId, true);
      client.requestBtw({
        projectId,
        coordinatorThreadId: primaryThreadId,
        text: "draft",
        repoId: null,
      });
      expect(socket.sent.at(-1)).toMatchObject({ payload: { type: "BtwRequested", repoId: null } });
      client.createThread({ projectId, title: "UI", repoId: "a" });
      expect(socket.sent.at(-1)).toMatchObject({ payload: { type: "CreateThread", repoId: "a" } });
      client.startArena({
        projectId,
        sourceThreadId: primaryThreadId,
        engines: ["claude", "codex"],
        prompt: "A/B",
        title: "Test",
        repoId: "a",
      });
      expect(socket.sent.at(-1)).toMatchObject({ payload: { type: "StartArena", repoId: "a" } });
      socket.simulateMessage({
        t: "delta",
        prevSeq: 1,
        seq: 2,
        ops: [{ op: "repositories.changed", projectId, repositories: [] }],
      });
      expect(store.state.repositories.a).toBeUndefined();
    } finally {
      client.dispose();
    }
  });

  it("subscribes on open, sends typed Phase 1 commands, and reconnects with epoch/lastSeq", () => {
    vi.useFakeTimers();
    const sockets: MockWebSocket[] = [];
    let clientRef: ReturnType<typeof createWorkspaceWsClient> | null = null;

    const store = createWorkspaceStore({
      resubscribe: () => {
        clientRef?.resubscribe();
      },
      requestBody: (mid) => {
        clientRef?.requestBody(mid);
      },
    });

    const client = createWorkspaceWsClient({
      store,
      url: "ws://127.0.0.1:43120/ws",
      initialProjectId: "proj-1",
      createSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    clientRef = client;

    expect(sockets).toHaveLength(1);
    expect(client.status()).toBe("connecting");

    const ws1 = sockets[0];
    if (!ws1) throw new Error("Expected an initial connection");
    ws1.simulateOpen();
    expect(client.status()).toBe("connected");
    expect(ws1.sent[0]).toEqual({
      t: "subscribe",
      projectId: "proj-1",
      liveThreads: [],
    });

    // Server sends initial snapshot
    ws1.simulateMessage({
      t: "snapshot",
      epoch: "ep-100",
      seq: 3,
      state: {
        projectId: "proj-1",
        projects: {},
        repositories: {},
        threads: {},
        turns: {},
        permissions: {},
        timeline: { "t-1": [] },
        items: {},
      },
    });

    client.setLiveThreads(["t-1"]);
    expect(ws1.sent[1]).toEqual({
      t: "subscribe",
      projectId: "proj-1",
      epoch: "ep-100",
      lastSeq: 3,
      liveThreads: ["t-1"],
    });

    // SendPrompt creates optimistic user message with same client ULID
    const promptRes = client.sendPrompt({
      projectId: "proj-1",
      threadId: "t-1",
      text: "Hello Claude",
    });
    expect(promptRes.sent).toBe(true);
    expect(store.state.items[promptRes.userMessageId]).toBeDefined();

    const promptFrame = ws1.sent[2];
    expect(promptFrame?.t).toBe("command");
    if (promptFrame?.t === "command" && promptFrame.payload.type === "SendPrompt") {
      expect(promptFrame.payload.userMessageId).toBe(promptRes.userMessageId);
      expect(promptFrame.payload.text).toBe("Hello Claude");
    }

    // ResolvePermission, CancelTurn, SwitchEngine
    client.resolvePermission({
      projectId: "proj-1",
      permissionId: "perm-9",
      decision: "approved",
    });
    client.cancelTurn({
      projectId: "proj-1",
      threadId: "t-1",
      turnId: promptRes.turnId,
    });
    client.switchEngine({
      projectId: "proj-1",
      threadId: "t-1",
      engine: "codex",
    });

    expect(ws1.sent.map((f) => (f.t === "command" ? f.payload.type : f.t))).toEqual([
      "subscribe",
      "subscribe",
      "SendPrompt",
      "ResolvePermission",
      "CancelTurn",
      "SwitchEngine",
    ]);

    // 応答待ちの送信が残ると全量を要求するため、通常の再接続として確定させておく。
    ws1.simulateMessage({ t: "command.ack", commandId: promptRes.commandId, ok: true, seq: 3 });

    // Disconnect triggers exponential backoff reconnect and resubscribes with epoch/lastSeq
    ws1.simulateClose();
    expect(client.status()).toBe("reconnecting");

    vi.advanceTimersByTime(500);
    expect(sockets).toHaveLength(2);
    const ws2 = sockets[1];
    if (!ws2) throw new Error("Expected a reconnection");
    ws2.simulateOpen();

    expect(client.status()).toBe("connected");
    expect(ws2.sent[0]).toEqual({
      t: "subscribe",
      projectId: "proj-1",
      epoch: "ep-100",
      lastSeq: 3,
      liveThreads: ["t-1"],
    });

    client.dispose();
  });

  it("ignores superseded project snapshots and uses a fresh cursor after a switch or reconnect", () => {
    vi.useFakeTimers();
    const store = createWorkspaceStore({ resubscribe: () => {}, requestBody: () => {} });
    const sockets: MockWebSocket[] = [];
    const client = createWorkspaceWsClient({
      store,
      url: "ws://127.0.0.1:43120/ws",
      createSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    const snapshot = (projectId: string, seq: number): ServerFrame => ({
      t: "snapshot",
      epoch: "ep",
      seq,
      state: {
        projectId,
        projects: {},
        repositories: {},
        threads: {},
        turns: {},
        permissions: {},
        timeline: {},
        items: {},
      },
    });
    const first = sockets[0];
    if (!first) throw new Error("Expected the initial connection");
    first.simulateOpen();
    first.simulateMessage(snapshot("default", 42));
    store.selectProject("saved");
    client.setSubscription("saved", ["saved-main"]);
    expect(first.sent.at(-1)).toEqual({
      t: "subscribe",
      projectId: "saved",
      liveThreads: ["saved-main"],
    });
    first.simulateMessage(snapshot("default", 43));
    expect(store.state.projectId).toBe("saved");
    expect(store.state.seq).toBe(42);
    first.simulateClose();
    vi.advanceTimersByTime(500);
    const next = sockets[1];
    if (!next) throw new Error("Expected a reconnection");
    next.simulateOpen();
    expect(next.sent[0]).toEqual({
      t: "subscribe",
      projectId: "saved",
      liveThreads: ["saved-main"],
    });
    next.simulateMessage(snapshot("saved", 7));
    expect(store.state.loadedProjectId).toBe("saved");
    client.setSubscription("saved", ["worker"]);
    expect(next.sent.at(-1)).toEqual({
      t: "subscribe",
      projectId: "saved",
      liveThreads: ["worker"],
      epoch: "ep",
      lastSeq: 7,
    });

    // A fast A → B → A must also request a snapshot even if B has not loaded yet.
    client.setSubscription("default", []);
    client.setSubscription("saved", ["worker"]);
    expect(next.sent.at(-1)).toEqual({
      t: "subscribe",
      projectId: "saved",
      liveThreads: ["worker"],
    });
    next.simulateMessage(snapshot("default", 50));
    expect(store.state.seq).toBe(7);
    expect(store.state.projectId).toBe("saved");
    client.dispose();
  });

  it("デモと同じ接続情報でも通常の非 E2EE リモートには差分を要求しない", () => {
    const url = "wss://offline.invalid/ws";
    const ws = new MockWebSocket(url);
    const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
    const client = createWorkspaceWsClient({
      store,
      url,
      initialProjectId: "acme-shop",
      createSocket: () => ws,
    });
    ws.simulateOpen();
    ws.simulateMessage({
      t: "snapshot",
      epoch: "offline",
      seq: 1,
      state: {
        projectId: "acme-shop",
        projects: {},
        repositories: {},
        threads: {},
        turns: {},
        permissions: {},
        timeline: {},
        items: {},
        authContext: {
          mode: "remote",
          scope: "full",
          deviceId: "demo",
          deviceName: "Offline Demo",
        },
      },
    });
    expect(store.state.authContext.mode).toBe("remote");
    expect(client.requestDiff("cart")).toBe(false);
    expect(ws.sent.some((f) => f.t === "requestDiff")).toBe(false);
    client.dispose();
    store.dispose();
  });

  it.each([
    ["latest_turn", true, false],
    ["since_last_review", false, true],
    ["latest_turn", false, false],
    ["since_last_review", true, true],
  ] as const)(
    "Compare と右ペインの差分を独立に受信する (%s, 全体要求が先 %s, 全体応答が先 %s)",
    (scope, requestAllFirst, receiveAllFirst) => {
      vi.useFakeTimers();
      const url = "ws://127.0.0.1:43120/ws";
      const ws = new MockWebSocket(url);
      const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
      const client = createWorkspaceWsClient({
        store,
        url,
        createSocket: () => ws,
        diffRequestTimeoutMs: 50,
      });
      ws.simulateOpen();
      const tid = "worker";
      const request = (all: boolean) => {
        expect(client.requestDiff(tid, all ? "all" : scope)).toBe(true);
        const sent = ws.sent.at(-1);
        if (sent?.t !== "requestDiff" || !sent.requestId) throw new Error("差分要求がありません");
        const requestId = sent.requestId;
        return () =>
          ws.simulateMessage({
            t: "diff",
            requestId,
            diff: {
              threadId: tid,
              repoId: "r",
              baseCommit: all ? "full" : "partial",
              headRef: "HEAD",
              files: [],
              truncated: false,
              ...(all ? {} : { scope }),
            },
          });
      };
      const first = request(requestAllFirst);
      const second = request(!requestAllFirst);
      const responses =
        requestAllFirst === receiveAllFirst
          ? ([first, second] as const)
          : ([second, first] as const);
      responses[0]();
      expect(store.state.diffLoading[tid]).toBe(!receiveAllFirst);
      expect(Boolean(store.state.scopedDiffStatus)).toBe(receiveAllFirst);
      responses[1]();
      expect(store.state.diffs[tid]?.baseCommit).toBe("full");
      expect(store.state.diffReceivedCount[tid]).toBe(1);
      expect(store.state.scopedDiff?.baseCommit).toBe("partial");
      expect(store.state.scopedDiffStatus).toBeNull();
      expect(store.state.diffLoading[tid]).toBe(false);
      const late = request(requestAllFirst);
      vi.advanceTimersByTime(25);
      const other = request(!requestAllFirst);
      vi.advanceTimersByTime(25);
      other();
      expect(store.state.diffReceivedCount[tid]).toBe(requestAllFirst ? 1 : 2);
      expect(store.state.diffError[tid]?.includes("timed out") ?? false).toBe(requestAllFirst);
      expect(store.state.scopedDiffStatus?.error?.includes("timed out") ?? false).toBe(
        !requestAllFirst,
      );
      late();
      expect(store.state.diffReceivedCount[tid]).toBe(2);
      expect(store.state.diffError[tid]).toBeNull();
      expect(store.state.diffLoading[tid]).toBe(false);
      expect(store.state.scopedDiffStatus).toBeNull();
      client.dispose();
      store.dispose();
    },
  );

  it.each(["all", "latest_turn", "since_last_review"] as const)(
    "タイムアウト後も最新の %s 差分だけを一度受理し、再要求前の応答は無視する",
    (scope) => {
      vi.useFakeTimers();
      const url = "ws://127.0.0.1:43120/ws";
      const ws = new MockWebSocket(url);
      const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
      const client = createWorkspaceWsClient({ store, url, createSocket: () => ws });
      const tid = "worker";
      const request = () => {
        expect(client.requestDiff(tid, scope)).toBe(true);
        const frame = ws.sent.at(-1);
        if (frame?.t !== "requestDiff" || !frame.requestId) throw new Error("差分要求がありません");
        const requestId = frame.requestId;
        return (baseCommit: string) =>
          ws.simulateMessage({
            t: "diff",
            requestId,
            diff: {
              threadId: tid,
              scope,
              repoId: "r",
              baseCommit,
              headRef: "HEAD",
              files: [],
              truncated: false,
            },
          });
      };
      const diff = () => (scope === "all" ? store.state.diffs[tid] : store.state.scopedDiff);
      const error = () =>
        scope === "all" ? store.state.diffError[tid] : store.state.scopedDiffStatus?.error;
      try {
        ws.simulateOpen();
        const stale = request();
        vi.advanceTimersByTime(10_001);
        expect(error()).toContain("timed out");
        const latest = request();
        vi.advanceTimersByTime(10_001);
        stale("stale");
        expect(diff()).toBeFalsy();
        expect(error()).toContain("timed out");
        latest("current");
        expect(diff()?.baseCommit).toBe("current");
        expect(error()).toBeFalsy();
        expect(store.state.diffLoading[tid]).toBeFalsy();
        expect(store.state.scopedDiffStatus).toBeNull();
        latest("duplicate");
        expect(diff()?.baseCommit).toBe("current");
      } finally {
        client.dispose();
        store.dispose();
      }
    },
  );

  it("clears diffLoading on requestDiff timeout so diffs remain retryable, and cancels timer when diff arrives", () => {
    vi.useFakeTimers();
    const sockets: MockWebSocket[] = [];
    const store = createWorkspaceStore({
      resubscribe: () => {},
      requestBody: () => {},
    });
    const client = createWorkspaceWsClient({
      store,
      url: "ws://127.0.0.1:43120/ws",
      diffRequestTimeoutMs: 50,
      createSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });

    const ws1 = sockets[0];
    if (!ws1) {
      throw new Error("Expected initial socket");
    }
    ws1.simulateOpen();

    expect(client.requestDiff("w-arena-1")).toBe(true);
    expect(store.state.diffLoading["w-arena-1"]).toBe(true);

    // Timeout clears diffLoading so manual/later retry is unblocked
    vi.advanceTimersByTime(50);
    expect(store.state.diffLoading["w-arena-1"]).toBe(false);

    // Retry succeeds and incoming diff clears timer before timeout
    expect(client.requestDiff("w-arena-1")).toBe(true);
    expect(store.state.diffLoading["w-arena-1"]).toBe(true);
    ws1.simulateMessage({
      t: "diff",
      diff: {
        threadId: "w-arena-1",
        repoId: "repo-1",
        baseCommit: "abc",
        headRef: "HEAD",
        files: [],
        truncated: false,
      },
    });
    expect(store.state.diffLoading["w-arena-1"]).toBe(false);
    expect(store.state.diffs["w-arena-1"]?.baseCommit).toBe("abc");

    // Advance past timeout deadline to ensure timer was cleared upon diff receipt
    vi.advanceTimersByTime(50);
    expect(store.state.diffLoading["w-arena-1"]).toBe(false);
    expect(store.state.diffError["w-arena-1"]).toBeNull();

    // Finding #17: stale delayed diff response (requestId diff-1) does not overwrite newer request (diff-2)
    expect(client.requestDiff("w-arena-1")).toBe(true);
    const reqFrames = ws1.sent.filter(
      (f): f is Extract<ClientFrame, { t: "requestDiff" }> => f.t === "requestDiff",
    );
    const olderReqId = reqFrames[reqFrames.length - 1]?.requestId;
    if (!olderReqId) {
      throw new Error("Expected requestId on initial requestDiff");
    }

    vi.advanceTimersByTime(50);
    expect(store.state.diffError["w-arena-1"]).toContain("timed out");

    expect(client.requestDiff("w-arena-1")).toBe(true);
    const reqFramesAfter = ws1.sent.filter(
      (f): f is Extract<ClientFrame, { t: "requestDiff" }> => f.t === "requestDiff",
    );
    const newerReqId = reqFramesAfter[reqFramesAfter.length - 1]?.requestId;
    if (!newerReqId) {
      throw new Error("Expected requestId on retried requestDiff");
    }
    expect(newerReqId).not.toBe(olderReqId);

    ws1.simulateMessage({
      t: "diff",
      requestId: newerReqId,
      diff: {
        threadId: "w-arena-1",
        repoId: "repo-1",
        baseCommit: "new-commit",
        headRef: "HEAD",
        files: [],
        truncated: false,
      },
    });
    expect(store.state.diffs["w-arena-1"]?.baseCommit).toBe("new-commit");
    const countAfterNew = store.state.diffReceivedCount["w-arena-1"];

    ws1.simulateMessage({
      t: "diff",
      requestId: olderReqId,
      diff: {
        threadId: "w-arena-1",
        repoId: "repo-1",
        baseCommit: "stale-commit",
        headRef: "HEAD",
        files: [],
        truncated: false,
      },
    });
    expect(store.state.diffs["w-arena-1"]?.baseCommit).toBe("new-commit");
    expect(store.state.diffReceivedCount["w-arena-1"]).toBe(countAfterNew);
    const tid = "w-arena-1";
    const diff = store.state.diffs[tid];
    if (!diff) throw new Error("全体差分がありません");
    client.requestDiff(tid, "latest_turn");
    const pending = ws1.sent.at(-1);
    client.requestDiff(tid, "since_last_review");
    const current = ws1.sent.at(-1);
    if (current?.t !== "requestDiff" || pending?.t !== "requestDiff")
      throw new Error("差分要求がありません");
    expect(current.scope).toBe("since_last_review");
    if (!current.requestId || !pending.requestId) throw new Error("差分要求の ID がありません");
    for (const requestId of [pending.requestId, current.requestId]) {
      ws1.simulateMessage({
        t: "diff",
        requestId,
        diff: { ...diff, scope: "latest_turn" },
      });
    }
    expect(store.state.diffLoading[tid]).toBe(false);
    expect(store.state.scopedDiffStatus).toEqual({
      threadId: tid,
      scope: "since_last_review",
      error: null,
    });
    expect(store.state.scopedDiff).toBeNull();
    ws1.simulateMessage({
      t: "diff",
      requestId: current.requestId,
      diff: { ...diff, scope: "since_last_review", baseCommit: "review" },
    });
    expect(store.state.scopedDiff?.baseCommit).toBe("review");
    expect(store.state.diffs[tid]?.baseCommit).toBe("new-commit");
    expect(store.state.diffLoading[tid]).toBe(false);

    client.dispose();
  });

  it("coalesces contiguous stream frames per animation frame and flushes synchronously before durable deltas", () => {
    const rafQueue: Array<() => void> = [];
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    (globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    };
    (globalThis as Record<string, unknown>).cancelAnimationFrame = () => {};

    try {
      const sockets: MockWebSocket[] = [];
      const requestBodyCalls: string[] = [];
      let resubscribeCalls = 0;
      const store = createWorkspaceStore({
        resubscribe: () => {
          resubscribeCalls += 1;
        },
        requestBody: (mid) => {
          requestBodyCalls.push(mid);
        },
      });
      const applyFrameSpy = vi.spyOn(store, "applyFrame");

      const client = createWorkspaceWsClient({
        store,
        url: "ws://127.0.0.1:43120/ws",
        initialProjectId: "proj-1",
        batchStreams: true,
        createSocket: (url) => {
          const ws = new MockWebSocket(url);
          sockets.push(ws);
          return ws;
        },
      });

      const ws = sockets[0];
      if (!ws) throw new Error("Expected initial socket");
      ws.simulateOpen();
      ws.simulateMessage({
        t: "snapshot",
        epoch: "ep-stream",
        seq: 1,
        state: {
          projectId: "proj-1",
          projects: {},
          repositories: {},
          threads: {},
          turns: {},
          permissions: {},
          timeline: { "t-1": ["m-1"] },
          items: {
            "m-1": {
              kind: "message",
              id: "m-1",
              threadId: "t-1",
              turnId: "turn-1",
              role: "assistant",
              status: "streaming",
              text: "",
            },
          },
        },
      });

      // Burst of 3 contiguous stream chunks should coalesce into 1 rAF flush
      applyFrameSpy.mockClear();
      ws.simulateMessage({ t: "stream", mid: "m-1", off: 0, text: "Hello " });
      ws.simulateMessage({ t: "stream", mid: "m-1", off: 6, text: "fast " });
      ws.simulateMessage({ t: "stream", mid: "m-1", off: 11, text: "world" });
      expect(applyFrameSpy).not.toHaveBeenCalled();
      expect(rafQueue).toHaveLength(1);

      // Flush rAF: store.applyFrame is called once with combined payload
      rafQueue.shift()?.();
      expect(applyFrameSpy).toHaveBeenCalledTimes(1);
      expect(applyFrameSpy).toHaveBeenCalledWith({
        t: "stream",
        mid: "m-1",
        off: 0,
        text: "Hello fast world",
      });
      const item1 = store.state.items["m-1"];
      expect(item1?.kind === "message" ? item1.text : "").toBe("Hello fast world");

      // Another burst followed immediately by durable message.completed before rAF fires:
      // must flush pending stream frames BEFORE applying message.completed so length matches (Zero-Flicker).
      ws.simulateMessage({ t: "stream", mid: "m-1", off: 16, text: "!" });
      ws.simulateMessage({
        t: "delta",
        prevSeq: 1,
        seq: 2,
        ops: [{ op: "message.completed", id: "m-1", len: 17 }],
      });

      const completedItem = store.state.items["m-1"];
      expect(completedItem?.kind === "message" ? completedItem.text : "").toBe("Hello fast world!");
      expect(completedItem?.kind === "message" ? completedItem.status : "").toBe("complete");
      expect(requestBodyCalls).toEqual([]);

      // Gap stream frame (non-contiguous offset) flushes buffered frames and triggers gap recovery immediately
      ws.simulateMessage({
        t: "delta",
        prevSeq: 2,
        seq: 3,
        ops: [
          {
            op: "message.started",
            item: {
              kind: "message",
              id: "m-2",
              threadId: "t-1",
              turnId: "turn-2",
              role: "assistant",
              status: "streaming",
              text: "",
            },
          },
        ],
      });
      ws.simulateMessage({ t: "stream", mid: "m-2", off: 0, text: "ab" });
      ws.simulateMessage({ t: "stream", mid: "m-2", off: 10, text: "z" });
      const item2 = store.state.items["m-2"];
      expect(item2?.kind === "message" ? item2.text : "").toBe("ab");
      expect(resubscribeCalls).toBe(1);

      client.dispose();
    } finally {
      (globalThis as Record<string, unknown>).requestAnimationFrame = origRaf;
      (globalThis as Record<string, unknown>).cancelAnimationFrame = origCancelRaf;
    }
  });
});

describe("Ephemeral Arena previews", () => {
  afterEach(() => vi.useRealTimers());

  function setup(url = "ws://localhost:43120/ws") {
    vi.useFakeTimers();
    const socket = new MockWebSocket(url);
    const store = createWorkspaceStore({ resubscribe: () => {}, requestBody: () => {} });
    const client = createWorkspaceWsClient({
      url,
      store,
      initialProjectId: "project",
      createSocket: () => socket,
    });
    socket.simulateOpen();
    return { store, client, socket };
  }
  function latest(socket: MockWebSocket) {
    const frame = socket.sent.at(-1);
    if (frame?.t !== "requestArenaPreview") throw new Error("Expected preview request");
    return {
      ...frame,
      t: "arenaPreview" as const,
      previews: [
        {
          threadId: "a",
          kind: "site" as const,
          entry: "index.html",
          url: `http://${"a".repeat(32)}.localhost:43225/`,
          modifiedAt: 1,
        },
        { threadId: "b", kind: "unavailable" as const, reason: "build" as const },
      ],
    };
  }

  it("delivers to the latest observation only and releases each server once", () => {
    const { client, socket, store } = setup();
    const first = vi.fn();
    const next = vi.fn();
    const stopFirst = client.observePreviews("arena", first);
    const old = latest(socket);
    const stopNext = client.observePreviews("arena", next);
    const current = latest(socket);
    stopFirst();
    socket.simulateMessage(old);
    socket.simulateMessage({ ...current, arenaId: "other" });
    expect(first).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    const before = JSON.stringify(store.state);
    socket.simulateMessage(current);
    vi.advanceTimersByTime(10_000);
    expect(next).toHaveBeenCalledExactlyOnceWith(current.previews);
    expect(JSON.stringify(store.state)).toBe(before);
    stopNext();
    stopNext();
    expect(socket.sent.filter((frame) => frame.t === "releaseArenaPreview")).toEqual([
      { t: "releaseArenaPreview", requestId: old.requestId },
      { t: "releaseArenaPreview", requestId: current.requestId },
    ]);
    client.disconnect();
  });

  it("falls back if a reply is malformed or late and does not reopen it", () => {
    const { client, socket } = setup();
    const receive = vi.fn();
    client.observePreviews("arena", receive);
    const current = latest(socket);
    socket.simulateMessage({
      ...current,
      previews: [
        {
          threadId: "a",
          kind: "site",
          entry: "index.html",
          url: "https://example.com/",
          modifiedAt: 1,
        },
      ],
    });
    expect(receive).not.toHaveBeenCalled();
    vi.advanceTimersByTime(8000);
    expect(socket.sent.at(-1)).toEqual({ t: "releaseArenaPreview", requestId: current.requestId });
    socket.simulateMessage(current);
    expect(receive).toHaveBeenCalledExactlyOnceWith([]);
    client.disconnect();
  });

  it("does not carry observations into a different project or connection", () => {
    const { client, socket } = setup();
    const receive = vi.fn();
    client.observePreviews("arena", receive);
    const old = latest(socket);
    client.setSubscription("two", []);
    expect(socket.sent.at(-2)).toEqual({ t: "releaseArenaPreview", requestId: old.requestId });
    socket.simulateMessage(old);
    client.observePreviews("arena2", receive);
    client.disconnect();
    vi.advanceTimersByTime(9000);
    expect(receive).not.toHaveBeenCalled();
  });
  it("observes only inline results after remote authentication", () => {
    const { client, socket } = setup("wss://work.example.org/ws");
    socket.simulateMessage({
      t: "snapshot",
      epoch: "ep",
      seq: 1,
      state: {
        projectId: "project",
        projects: {},
        repositories: {},
        threads: {},
        turns: {},
        permissions: {},
        timeline: {},
        items: {},
        authContext: { mode: "remote", scope: "supervisor", deviceId: "d", deviceName: "mobile" },
      },
    });
    expect(client.canPreview()).toBe(true);
    const receive = vi.fn();
    const stop = client.observePreviews("arena", receive);
    const frame = latest(socket);
    socket.simulateMessage(frame);
    vi.advanceTimersByTime(19_999);
    expect(receive).not.toHaveBeenCalled();
    const previews = [
      {
        threadId: "a",
        kind: "site" as const,
        entry: "preview.html",
        modifiedAt: 1,
        srcdoc: "<b>Hello</b>",
      },
    ];
    socket.simulateMessage({ ...frame, previews });
    expect(receive).toHaveBeenCalledExactlyOnceWith(previews);
    stop();
    const timeout = vi.fn();
    client.observePreviews("arena", timeout);
    const pending = latest(socket);
    vi.advanceTimersByTime(19_999);
    expect(timeout).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(timeout).toHaveBeenCalledExactlyOnceWith([]);
    expect(socket.sent.at(-1)).toEqual({ t: "releaseArenaPreview", requestId: pending.requestId });
    client.disconnect();
  });
  it("sends nothing to a remote host even without pairing metadata", () => {
    const { client, socket } = setup("wss://work.example.org/ws");
    expect(client.canPreview()).toBe(false);
    const receive = vi.fn();
    client.observePreviews("arena", receive)();
    expect(receive).toHaveBeenCalledExactlyOnceWith([]);
    expect(socket.sent.map((f) => f.t)).toEqual(["subscribe"]);
    client.disconnect();
  });
  it("accepts text-only and mixed text+url previews on local connections while rejecting inline site srcdoc locally", () => {
    const { client, socket } = setup("ws://localhost:43120/ws");
    const receiveTextOnly = vi.fn();
    const stop1 = client.observePreviews("arena-text", receiveTextOnly);
    const frame1 = latest(socket);
    const textOnlyPreviews = [
      {
        threadId: "a",
        kind: "markdown" as const,
        entry: "preview.md",
        modifiedAt: 1,
        text: "# Candidate A",
      },
      {
        threadId: "b",
        kind: "table" as const,
        format: "csv" as const,
        entry: "preview.csv",
        modifiedAt: 2,
        text: "k,v\n1,2",
      },
    ];
    socket.simulateMessage({ ...frame1, previews: textOnlyPreviews });
    expect(receiveTextOnly).toHaveBeenCalledExactlyOnceWith(textOnlyPreviews);
    stop1();

    const receiveMixed = vi.fn();
    const stop2 = client.observePreviews("arena-mixed", receiveMixed);
    const frame2 = latest(socket);
    // Reject inline srcdoc on local connection
    socket.simulateMessage({
      ...frame2,
      previews: [
        {
          threadId: "a",
          kind: "markdown" as const,
          entry: "preview.md",
          modifiedAt: 1,
          text: "# A",
        },
        {
          threadId: "b",
          kind: "site" as const,
          entry: "preview.html",
          modifiedAt: 2,
          srcdoc: "<b>inline</b>",
        },
      ],
    });
    expect(receiveMixed).not.toHaveBeenCalled();

    const mixedPreviews = [
      {
        threadId: "a",
        kind: "markdown" as const,
        entry: "preview.md",
        modifiedAt: 1,
        text: "# A",
      },
      {
        threadId: "b",
        kind: "site" as const,
        entry: "preview.html",
        modifiedAt: 2,
        url: `http://${"a".repeat(32)}.localhost:43121/`,
      },
    ];
    socket.simulateMessage({ ...frame2, previews: mixedPreviews });
    expect(receiveMixed).toHaveBeenCalledExactlyOnceWith(mixedPreviews);
    stop2();
    client.disconnect();
  });
});

describe("Native repository directory picker", () => {
  it("prefers window.anyprojectsDesktop.pickRepositoryDirectories when available", async () => {
    const socket = new MockWebSocket("ws://localhost:43120/ws");
    const store = createWorkspaceStore({ resubscribe: () => {}, requestBody: () => {} });
    const client = createWorkspaceWsClient({
      url: "ws://localhost:43120/ws",
      store,
      initialProjectId: "project",
      createSocket: () => socket,
    });
    socket.simulateOpen();

    const picker = vi.fn(async () => ({ cancelled: false, paths: ["/Users/dev/repo-a"] }));
    const origWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      anyprojectsDesktop: { pickRepositoryDirectories: picker },
    };
    try {
      const result = await client.pickRepositoryDirectories(
        new Proxy(
          {
            defaultPath: "/Users/dev",
            multiple: true,
            get title() {
              return "Select Git repositories";
            },
            ignored: () => {},
          },
          {},
        ),
      );
      const passed = (picker.mock.calls[0] as unknown[])[0];
      expect(Object.getOwnPropertyDescriptor(passed, "title")?.get).toBeUndefined();
      expect(structuredClone(passed)).toEqual(passed);
      expect(result).toEqual({
        supported: true,
        cancelled: false,
        paths: ["/Users/dev/repo-a"],
      });
      expect(picker).toHaveBeenCalledExactlyOnceWith({
        defaultPath: "/Users/dev",
        multiple: true,
        title: "Select Git repositories",
      });
      picker.mockImplementationOnce(async () => ({ cancelled: true, paths: [], error: true }));
      picker.mockImplementationOnce(() => {
        throw new Error("contextBridge");
      });
      for (let i = 0; i < 2; i++)
        expect(await client.pickRepositoryDirectories()).toEqual({
          supported: false,
          cancelled: true,
          paths: [],
          reason: "error",
        });
      expect(socket.sent.filter((f) => f.t === "requestPickRepositoryDirectories")).toHaveLength(0);
    } finally {
      if (origWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = origWindow;
      }
      client.dispose();
    }
  });

  it("falls back to local WS requestPickRepositoryDirectories when desktop bridge is absent", async () => {
    const socket = new MockWebSocket("ws://localhost:43120/ws");
    const store = createWorkspaceStore({ resubscribe: () => {}, requestBody: () => {} });
    const client = createWorkspaceWsClient({
      url: "ws://localhost:43120/ws",
      store,
      initialProjectId: "project",
      createSocket: () => socket,
    });
    socket.simulateOpen();

    const pending = client.pickRepositoryDirectories({ defaultPath: "/Users/dev", multiple: true });
    const req = socket.sent.find((f) => f.t === "requestPickRepositoryDirectories");
    expect(req).toMatchObject({
      t: "requestPickRepositoryDirectories",
      defaultPath: "/Users/dev",
      multiple: true,
    });
    if (req?.t !== "requestPickRepositoryDirectories") {
      throw new Error("Expected requestPickRepositoryDirectories frame");
    }
    socket.simulateMessage({
      t: "repositoryDirectoryPickResult",
      requestId: req.requestId,
      supported: true,
      cancelled: false,
      paths: ["/Users/dev/repo-a", "/Users/dev/repo-b"],
    });
    await expect(pending).resolves.toEqual({
      supported: true,
      cancelled: false,
      paths: ["/Users/dev/repo-a", "/Users/dev/repo-b"],
    });
    client.dispose();
  });

  it("returns unsupported immediately for remote hosts without sending WS frames", async () => {
    const socket = new MockWebSocket("wss://work.example.org/ws");
    const store = createWorkspaceStore({ resubscribe: () => {}, requestBody: () => {} });
    const client = createWorkspaceWsClient({
      url: "wss://work.example.org/ws",
      store,
      initialProjectId: "project",
      createSocket: () => socket,
    });
    socket.simulateOpen();

    const result = await client.pickRepositoryDirectories({ multiple: false });
    expect(result).toEqual({ supported: false, cancelled: true, paths: [] });
    expect(socket.sent.filter((f) => f.t === "requestPickRepositoryDirectories")).toHaveLength(0);
    client.dispose();
  });

  it("supports excludeArchivedHistory subscribe flag and on-demand requestThreadHistory hydration", () => {
    const socket = new MockWebSocket("ws://127.0.0.1:43120/ws");
    const store = createWorkspaceStore({ resubscribe: () => {}, requestBody: () => {} });
    const client = createWorkspaceWsClient({
      url: "ws://127.0.0.1:43120/ws",
      store,
      initialProjectId: "proj-compact",
      createSocket: () => socket,
      excludeArchivedHistory: true,
    });
    socket.simulateOpen();

    expect(socket.sent.find((f) => f.t === "subscribe")).toEqual({
      t: "subscribe",
      projectId: "proj-compact",
      liveThreads: [],
      excludeArchivedHistory: true,
    });

    socket.simulateMessage({
      t: "snapshot",
      epoch: "ep-compact",
      seq: 5,
      state: {
        projectId: "proj-compact",
        projects: {},
        repositories: {},
        threads: {},
        turns: {},
        permissions: {},
        timeline: { "th-arch": [] },
        items: {},
        omittedHistoryThreadIds: ["th-arch"],
      },
    });
    expect(store.state.omittedHistoryThreads["th-arch"]).toBe(true);
    const versionBefore = store.timelineVersion();

    // Deduplicates concurrent requests for the same archived thread
    expect(client.requestThreadHistory("th-arch")).toBe(true);
    expect(client.requestThreadHistory("th-arch")).toBe(false);
    expect(store.state.loadingThreadHistory["th-arch"]).toBe(true);

    const histReq = socket.sent.find((f) => f.t === "requestThreadHistory");
    if (histReq?.t !== "requestThreadHistory") {
      throw new Error("Expected requestThreadHistory frame");
    }
    expect(histReq.threadId).toBe("th-arch");

    socket.simulateMessage({
      t: "threadHistory",
      requestId: histReq.requestId,
      threadId: "th-arch",
      timeline: ["msg-arch-1"],
      items: {
        "msg-arch-1": {
          kind: "message",
          id: "msg-arch-1",
          threadId: "th-arch",
          turnId: "turn-arch-1",
          role: "assistant",
          status: "complete",
          text: "Archived summary",
          ordinal: 0,
          createdAt: 1000,
        },
      },
    });

    expect(store.state.omittedHistoryThreads["th-arch"]).toBeUndefined();
    expect(store.state.loadingThreadHistory["th-arch"]).toBeUndefined();
    expect(store.state.timeline["th-arch"]).toEqual(["msg-arch-1"]);
    expect(store.state.items["msg-arch-1"]).toMatchObject({ text: "Archived summary" });
    expect(store.timelineVersion()).toBeGreaterThan(versionBefore);

    client.dispose();
    store.dispose();
  });

  it("deduplicates redundant setSubscription and setLiveThreads frames on the same open socket", () => {
    const sockets: MockWebSocket[] = [];
    const store = createWorkspaceStore({ resubscribe: () => {}, requestBody: () => {} });
    const client = createWorkspaceWsClient({
      store,
      url: "ws://127.0.0.1:43120/ws",
      initialProjectId: "proj-1",
      createSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    try {
      const ws1 = sockets[0];
      if (!ws1) throw new Error("Expected initial socket");
      ws1.simulateOpen();
      expect(ws1.sent.filter((f) => f.t === "subscribe")).toHaveLength(1);

      // Identical (projectId, liveThreads) right after onopen is skipped
      client.setSubscription("proj-1", []);
      expect(ws1.sent.filter((f) => f.t === "subscribe")).toHaveLength(1);

      // Snapshot arrives, then setting new liveThreads sends once
      ws1.simulateMessage({
        t: "snapshot",
        epoch: "ep-1",
        seq: 1,
        state: {
          projectId: "proj-1",
          projects: {},
          repositories: {},
          threads: {},
          turns: {},
          permissions: {},
          timeline: {},
          items: {},
        },
      });
      client.setSubscription("proj-1", ["th-1", "th-2"]);
      expect(ws1.sent.filter((f) => f.t === "subscribe")).toHaveLength(2);

      // Order-insensitive and duplicate-insensitive repeats on same open socket are skipped
      client.setSubscription("proj-1", ["th-2", "th-1"]);
      client.setSubscription("proj-1", ["th-1", "th-2", "th-1"]);
      client.setLiveThreads(["th-2", "th-1"]);
      expect(ws1.sent.filter((f) => f.t === "subscribe")).toHaveLength(2);

      // forceFullSnapshot=true bypasses deduplication and omits epoch/lastSeq
      client.setSubscription("proj-1", ["th-1", "th-2"], true);
      const forced = ws1.sent.at(-1);
      expect(forced).toEqual({
        t: "subscribe",
        projectId: "proj-1",
        liveThreads: ["th-1", "th-2"],
      });
      expect(ws1.sent.filter((f) => f.t === "subscribe")).toHaveLength(3);

      // After reconnect (new socket), subscription state resets and sends fresh subscribe on open
      client.reconnectNow();
      const ws2 = sockets[1];
      if (!ws2) throw new Error("Expected reconnected socket");
      ws2.simulateOpen();
      expect(ws2.sent.filter((f) => f.t === "subscribe")).toHaveLength(1);

      // And subsequent redundant call on ws2 is skipped again
      client.setSubscription("proj-1", ["th-2", "th-1"]);
      expect(ws2.sent.filter((f) => f.t === "subscribe")).toHaveLength(1);

      // Switching liveThreads sends once
      client.setSubscription("proj-1", ["th-3"]);
      expect(ws2.sent.filter((f) => f.t === "subscribe")).toHaveLength(2);
    } finally {
      client.dispose();
      store.dispose();
    }
  });

  it("exposes direct_http attachment endpoint/auth config and respects e2ee_chunk, scope, and unavailability", () => {
    const store = createWorkspaceStore({ resubscribe: () => {}, requestBody: () => {} });
    const sockets: MockWebSocket[] = [];
    const client = createWorkspaceWsClient({
      store,
      url: "ws://127.0.0.1:43120/ws",
      localToken: "apl_local_secret_123",
      pairingToken: null,
      createSocket: (url) => {
        const ws = new MockWebSocket(url);
        sockets.push(ws);
        return ws;
      },
    });
    try {
      const ws1 = sockets[0];
      if (!ws1) throw new Error("Expected initial socket");
      ws1.simulateOpen();

      // Default local direct_http returns loopback /api/attachments + local token header
      expect(client.getAttachmentHttpTarget()).toEqual({
        endpointUrl: "http://127.0.0.1:43120/api/attachments",
        headers: { [LOCAL_WS_TOKEN_HEADER]: "apl_local_secret_123" },
      });

      // Marking endpoint unavailable suppresses HTTP until endpoint switch
      client.markAttachmentHttpUnavailable("http://127.0.0.1:43120/api/attachments");
      expect(client.getAttachmentHttpTarget()).toBeNull();

      // Switching to remote Tailscale wss with pairingToken resets unavailable set and uses Bearer header
      client.switchEndpoint({
        url: "wss://box.tail.ts.net/ws",
        pairingToken: "apd_remote_token_456",
        localToken: null,
        allowTailscaleWss: true,
      });
      const ws2 = sockets[1];
      if (!ws2) throw new Error("Expected switched socket");
      ws2.simulateOpen();
      ws2.simulateMessage({
        t: "snapshot",
        epoch: "ep-r",
        seq: 1,
        state: {
          projectId: CHAT_SCOPE,
          projects: {},
          repositories: {},
          threads: {},
          turns: {},
          permissions: {},
          timeline: {},
          items: {},
          authContext: { mode: "remote", scope: "full", deviceId: "d1", deviceName: "Laptop" },
          mediaDeliveryMode: "direct_http",
        },
      });
      expect(client.getAttachmentHttpTarget()).toEqual({
        endpointUrl: "https://box.tail.ts.net/api/attachments",
        headers: { Authorization: "Bearer apd_remote_token_456" },
      });

      // e2ee_chunk delivery mode disables direct HTTP
      ws2.simulateMessage({
        t: "snapshot",
        epoch: "ep-r",
        seq: 2,
        state: {
          projectId: CHAT_SCOPE,
          projects: {},
          repositories: {},
          threads: {},
          turns: {},
          permissions: {},
          timeline: {},
          items: {},
          authContext: { mode: "remote", scope: "full", deviceId: "d1", deviceName: "Laptop" },
          mediaDeliveryMode: "e2ee_chunk",
        },
      });
      expect(client.getAttachmentHttpTarget()).toBeNull();

      // supervisor scope also disables direct HTTP
      ws2.simulateMessage({
        t: "snapshot",
        epoch: "ep-r",
        seq: 3,
        state: {
          projectId: CHAT_SCOPE,
          projects: {},
          repositories: {},
          threads: {},
          turns: {},
          permissions: {},
          timeline: {},
          items: {},
          authContext: {
            mode: "remote",
            scope: "supervisor",
            deviceId: "d1",
            deviceName: "Laptop",
          },
          mediaDeliveryMode: "direct_http",
        },
      });
      expect(client.getAttachmentHttpTarget()).toBeNull();
    } finally {
      client.dispose();
      store.dispose();
    }
  });
});

describe("Desktop durable draft persistence helpers (M3)", () => {
  function makeMemoryStorage(options?: {
    throwOnWrite?: boolean;
    throwOnRemove?: boolean;
  }): Storage & { setThrowOnWrite(v: boolean): void; setThrowOnRemove(v: boolean): void } {
    let throwOnWrite = options?.throwOnWrite ?? false;
    let throwOnRemove = options?.throwOnRemove ?? false;
    const map = new Map<string, string>();
    return {
      setThrowOnWrite(v: boolean) {
        throwOnWrite = v;
      },
      setThrowOnRemove(v: boolean) {
        throwOnRemove = v;
      },
      get length() {
        return map.size;
      },
      clear() {
        map.clear();
      },
      getItem(key: string) {
        return map.get(key) ?? null;
      },
      key(index: number) {
        return Array.from(map.keys())[index] ?? null;
      },
      removeItem(key: string) {
        if (throwOnRemove) throw new Error("RemoveBlocked");
        map.delete(key);
      },
      setItem(key: string, value: string) {
        if (throwOnWrite) throw new Error("QuotaExceededError");
        map.set(key, value);
      },
    };
  }

  it("scopes Desktop persisted drafts by hostId so Host A -> unload -> Host B never leaks drafts (Opus #2)", () => {
    const local = makeMemoryStorage();
    const sessionA = makeMemoryStorage();

    // Host A saves a shared new-chat draft (`@draft/__chats__`) before hidden-window unload
    expect(
      persistUiSessionWithFallback(
        {
          selectedProjectId: CHAT_SCOPE,
          draftsByThread: { [`@draft/${CHAT_SCOPE}`]: "secret draft for Host A" },
        },
        local,
        "host-a",
        sessionA,
      ),
    ).toBe(true);

    // After hidden-window destroy + tray switch to Host B, a fresh renderer has empty sessionStorage
    const freshSessionB = makeMemoryStorage();
    // Before getHosts() resolves hostId (null), nothing is restored from localStorage
    expect(loadDesktopOrSessionUiState(local, null, freshSessionB)).toEqual({});
    // Once Host B resolves, Host A's draft is NOT restored into Host B
    expect(loadDesktopOrSessionUiState(local, "host-b", freshSessionB)).toEqual({});
    // Switching back to Host A still restores Host A's own draft
    expect(loadDesktopOrSessionUiState(local, "host-a", freshSessionB).draftsByThread).toEqual({
      [`@draft/${CHAT_SCOPE}`]: "secret draft for Host A",
    });

    // Clearing a removed host deletes its scoped entry without touching other hosts
    expect(
      persistUiSessionWithFallback(
        { draftsByThread: { [`@draft/${CHAT_SCOPE}`]: "draft for Host B" } },
        local,
        "host-b",
        freshSessionB,
      ),
    ).toBe(true);
    clearDesktopHostUiState("host-a", local, freshSessionB);
    expect(loadDesktopOrSessionUiState(local, "host-a", freshSessionB)).toEqual({});
    expect(loadDesktopOrSessionUiState(local, "host-b", freshSessionB).draftsByThread).toEqual({
      [`@draft/${CHAT_SCOPE}`]: "draft for Host B",
    });
  });

  it("clears stale localStorage entry and prefers sessionStorage fallback when setItem fails (Opus #7)", () => {
    const local = makeMemoryStorage();
    const session = makeMemoryStorage();

    // 1. Initial durable save succeeds in localStorage
    expect(
      persistUiSessionWithFallback(
        { draftsByThread: { "th-1": "stale old draft" } },
        local,
        "local",
        session,
      ),
    ).toBe(true);
    expect(local.getItem(buildDesktopHostUiSessionKey("local"))).toContain("stale old draft");

    // 2. Subsequent localStorage.setItem fails (QuotaExceeded) -> falls back to sessionStorage
    //    and removes the stale localStorage entry so reload restores the newer draft
    local.setThrowOnWrite(true);
    expect(
      persistUiSessionWithFallback(
        { draftsByThread: { "th-1": "fresh newer draft" } },
        local,
        "local",
        session,
      ),
    ).toBe(false);
    expect(local.getItem(buildDesktopHostUiSessionKey("local"))).toBeNull();
    expect(loadDesktopOrSessionUiState(local, "local", session).draftsByThread).toEqual({
      "th-1": "fresh newer draft",
    });

    // 3. Even if localStorage.removeItem ALSO fails, reload still prefers sessionStorage fallback
    local.setThrowOnWrite(false);
    expect(
      persistUiSessionWithFallback(
        { draftsByThread: { "th-1": "older persisted" } },
        local,
        "local",
        session,
      ),
    ).toBe(true);
    expect(session.getItem(buildDesktopHostUiSessionKey("local"))).toBeNull();
    local.setThrowOnWrite(true);
    local.setThrowOnRemove(true);
    expect(
      persistUiSessionWithFallback(
        { draftsByThread: { "th-1": "newest fallback" } },
        local,
        "local",
        session,
      ),
    ).toBe(false);
    expect(loadDesktopOrSessionUiState(local, "local", session).draftsByThread).toEqual({
      "th-1": "newest fallback",
    });
  });

  it("blocks hidden Electron window unload whenever unsent/uploading attachments exist or durable persistence fails (Opus #3)", () => {
    // Persisted text draft alone allows hidden-window unload
    expect(
      shouldReportDesktopUnsavedDrafts({
        hasAnyUnsavedDraft: true,
        hasPendingAttachments: false,
        draftsPersistedToDurableStorage: true,
      }),
    ).toBe(false);

    // Any composer attachment (uploaded or uploading) ALWAYS blocks unload even when localStorage succeeds
    expect(
      shouldReportDesktopUnsavedDrafts({
        hasAnyUnsavedDraft: false,
        hasPendingAttachments: true,
        draftsPersistedToDurableStorage: true,
      }),
    ).toBe(true);
    expect(
      shouldReportDesktopUnsavedDrafts({
        hasAnyUnsavedDraft: true,
        hasPendingAttachments: true,
        draftsPersistedToDurableStorage: true,
      }),
    ).toBe(true);

    // Unpersisted text draft blocks unload when localStorage fails
    expect(
      shouldReportDesktopUnsavedDrafts({
        hasAnyUnsavedDraft: true,
        hasPendingAttachments: false,
        draftsPersistedToDurableStorage: false,
      }),
    ).toBe(true);
    expect(
      shouldReportDesktopUnsavedDrafts({
        hasAnyUnsavedDraft: false,
        hasPendingAttachments: false,
        draftsPersistedToDurableStorage: false,
      }),
    ).toBe(false);
  });

  it("prefers global desktopModelPreferences over stale host-scoped chatOptions and recentModels (Opus Round 2 #2)", () => {
    const local = makeMemoryStorage();
    const session = makeMemoryStorage();

    // Host A persisted an older host-scoped session containing older model choices
    persistUiSessionWithFallback(
      {
        selectedProjectId: CHAT_SCOPE,
        draftsByThread: { [`@draft/${CHAT_SCOPE}`]: "Host A draft" },
        chatOptions: { [CHAT_SCOPE]: { engine: "claude", model: "claude-old", effort: "low" } },
        recentModels: [{ engine: "claude", model: "claude-old", effort: "low" }],
      },
      local,
      "local",
      session,
    );

    // User switched to Host B and updated global desktop model preferences before unload
    const globalDesktopPrefs = {
      chatOptions: { [CHAT_SCOPE]: { engine: "codex" as const, model: "gpt-5.4", effort: "high" } },
      recentModels: [
        { engine: "codex" as const, model: "gpt-5.4", effort: "high" },
        { engine: "claude" as const, model: "claude-old", effort: "low" },
      ],
    };

    // Returning to local after unload must keep Host A's drafts while preserving Host B's newer global model preferences
    const reloadedHostA = loadDesktopOrSessionUiState(local, "local", makeMemoryStorage());
    const merged = mergeInitialUiSession(globalDesktopPrefs, reloadedHostA);
    expect(merged.draftsByThread).toEqual({ [`@draft/${CHAT_SCOPE}`]: "Host A draft" });
    expect(merged.chatOptions).toEqual(globalDesktopPrefs.chatOptions);
    expect(merged.recentModels).toEqual(globalDesktopPrefs.recentModels);

    // When global desktop model preferences are absent (e.g. non-file: browser or first upgrade), fallback to session values
    const fallbackMerged = mergeInitialUiSession({}, reloadedHostA);
    expect(fallbackMerged.chatOptions).toEqual(reloadedHostA.chatOptions);
    expect(fallbackMerged.recentModels).toEqual(reloadedHostA.recentModels);
  });

  it("preserves paused mid-playback media and revealed untrusted media on desktop/browser tab switch while always disposing on mobile (Opus Round 2 #3)", () => {
    expect(hasActiveOrPausedMediaElements([{ paused: true, ended: false, currentTime: 0 }])).toBe(
      false,
    );
    expect(hasActiveOrPausedMediaElements([{ paused: true, ended: false, currentTime: 120 }])).toBe(
      true,
    );
    expect(hasActiveOrPausedMediaElements([{ paused: false, ended: false, currentTime: 0 }])).toBe(
      true,
    );
    expect(hasActiveOrPausedMediaElements([{ paused: true, ended: true, currentTime: 120 }])).toBe(
      false,
    );

    // Desktop/browser: idle, unrevealed, no preview -> dispose cleanly on hide
    expect(
      shouldDisposeMediaOnDocumentHidden({
        isMobile: false,
        hasActiveOrPausedMedia: false,
        hasOpenPreview: false,
        hasRevealedUntrustedMedia: false,
      }),
    ).toBe(true);

    // Desktop/browser: paused at 2:00 -> keep media intact across tab switch
    expect(
      shouldDisposeMediaOnDocumentHidden({
        isMobile: false,
        hasActiveOrPausedMedia: true,
        hasOpenPreview: false,
        hasRevealedUntrustedMedia: false,
      }),
    ).toBe(false);

    // Desktop/browser: user revealed untrusted media -> keep revealed state across tab switch
    expect(
      shouldDisposeMediaOnDocumentHidden({
        isMobile: false,
        hasActiveOrPausedMedia: false,
        hasOpenPreview: false,
        hasRevealedUntrustedMedia: true,
      }),
    ).toBe(false);

    // Desktop/browser: file preview open -> keep preview intact across tab switch
    expect(
      shouldDisposeMediaOnDocumentHidden({
        isMobile: false,
        hasActiveOrPausedMedia: false,
        hasOpenPreview: true,
        hasRevealedUntrustedMedia: false,
      }),
    ).toBe(false);

    // Mobile shell: ALWAYS dispose on hide (INV-MED-003 RAM-only protection)
    expect(
      shouldDisposeMediaOnDocumentHidden({
        isMobile: true,
        hasActiveOrPausedMedia: true,
        hasOpenPreview: true,
        hasRevealedUntrustedMedia: true,
      }),
    ).toBe(true);
  });

  it("caches hasHarness=true in parallel verification checks without caching hasHarness=false across project switches/reconnects (Opus #8)", async () => {
    const tracker = createVerificationHarnessTracker(4);
    const resolvers = new Map<string, (hasHarness: boolean) => void>();
    const calls: string[] = [];

    const requestVerification = vi.fn(
      ({ repoId }: { readonly repoId: string }) =>
        new Promise<
          Extract<import("@anyprojects/contracts").VerificationReply, { t: "verificationCatalog" }>
        >((resolve) => {
          calls.push(repoId);
          resolvers.set(repoId, (hasHarness) =>
            resolve({
              t: "verificationCatalog",
              requestId: `req-${repoId}`,
              catalog: {
                repoId,
                source: "main",
                hasHarness,
                tla: [],
                lean: [],
                ui: [],
                boundaries: [],
              },
            }),
          );
        }),
    );

    // 1. Checks multiple repos in parallel and does NOT cache hasHarness=false
    const onVerified1 = vi.fn();
    const pending1 = tracker.checkProjectRepos(
      "proj-1",
      ["repo-a", "repo-b"],
      requestVerification,
      onVerified1,
    );
    expect(calls).toEqual(["repo-a", "repo-b"]);
    resolvers.get("repo-a")?.(false);
    resolvers.get("repo-b")?.(false);
    expect(await pending1).toBe(false);
    expect(onVerified1).not.toHaveBeenCalled();
    expect(tracker.hasCachedHarness("proj-1", ["repo-a", "repo-b"])).toBe(false);

    // 2. After project switch or reconnect, re-queries and picks up a newly added harness
    calls.length = 0;
    const onVerified2 = vi.fn();
    const pending2 = tracker.checkProjectRepos(
      "proj-1",
      ["repo-a", "repo-b"],
      requestVerification,
      onVerified2,
    );
    expect(calls).toEqual(["repo-a", "repo-b"]);
    resolvers.get("repo-a")?.(false);
    resolvers.get("repo-b")?.(true);
    expect(await pending2).toBe(true);
    expect(onVerified2).toHaveBeenCalledTimes(1);
    expect(tracker.hasCachedHarness("proj-1", ["repo-a", "repo-b"])).toBe(true);

    // 3. Subsequent visits/reconnects hit cache with zero verification RPCs
    calls.length = 0;
    const onVerified3 = vi.fn();
    expect(
      await tracker.checkProjectRepos(
        "proj-1",
        ["repo-a", "repo-b"],
        requestVerification,
        onVerified3,
      ),
    ).toBe(true);
    expect(calls).toEqual([]);
    expect(onVerified3).toHaveBeenCalledTimes(1);

    // 4. clear() (host switch) drops cached true entries
    tracker.clear();
    expect(tracker.hasCachedHarness("proj-1", ["repo-a", "repo-b"])).toBe(false);
  });
});

it("初回の既定購読でも epoch 照合前の更新・全コマンド・転送・認証・プレビューを拒否し、重複なら停止する", async () => {
  const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
  const ws = new MockWebSocket("ws://127.0.0.1:43120/ws");
  const acceptEpoch = vi.fn(() => ({ accepted: false as const, duplicateOf: "first" }));
  const client = createWorkspaceWsClient({ store, createSocket: () => ws, acceptEpoch });
  try {
    const apply = vi.spyOn(store, "applyFrame");
    const error = vi.spyOn(store, "onCommandError");
    ws.simulateOpen();
    expect(client.workspaceVerified()).toBe(false);
    const before = ws.sent.length;
    ws.simulateMessage({ t: "threadSummaries", summaries: [] });
    ws.simulateMessage({ t: "stream", mid: "m", off: 0, text: "no" });
    expect(
      client.resolvePermission({ projectId: "p", permissionId: "approval", decision: "approved" })
        .sent,
    ).toBe(false);
    expect(store.state.lastError).toMatchObject({
      code: "WORKSPACE_NOT_SYNCED",
      message: expect.stringContaining("Nothing was sent"),
    });
    expect(store.state.pendingCommands).toEqual({});
    expect(client.createProject({ name: "not sent" }).sent).toBe(false);
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ code: "WORKSPACE_NOT_SYNCED" }));
    expect(client.canSendEngineAuth()).toBe(false);
    expect(client.getAttachmentHttpTarget()).toBeNull();
    expect(await client.pickRepositoryDirectories()).toMatchObject({ supported: false });
    expect(await client.requestFilePreview({ kind: "open", projectId: "p", path: "/x" })).toEqual({
      kind: "unavailable",
    });
    await expect(
      client.transferAttachment({
        t: "attachment",
        requestId: "r",
        op: "begin",
        id: "id",
        threadId: "thread",
        projectId: "p",
        offset: 0,
      }),
    ).rejects.toThrow();
    const receive = vi.fn();
    client.observePreviews("arena", receive)();
    expect(receive).toHaveBeenCalledWith([]);
    expect(ws.sent).toHaveLength(before);
    ws.simulateMessage({
      t: "snapshot",
      epoch: "same",
      seq: 1,
      state: {
        projectId: "other",
        projects: {},
        repositories: {},
        threads: {},
        turns: {},
        permissions: {},
        timeline: {},
        items: {},
      },
    });
    expect(acceptEpoch).toHaveBeenCalledWith("same");
    expect(client.duplicateOf()).toBe("first");
    expect(client.status()).toBe("disconnected");
    expect(ws.readyState).toBe(3);
    expect(apply).not.toHaveBeenCalled();
    expect(store.state.epoch).toBeNull();
  } finally {
    client.dispose();
  }
});

it("背景の liveThreads は空、再接続は毎回完全同期し遅延 snapshot を epoch 登録前に捨てる", () => {
  const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
  store.selectProjectThread("p", "t");
  store.selectThread("t");
  const ws = new MockWebSocket("ws://127.0.0.1:43120/ws");
  const acceptEpoch = vi.fn(() => ({ accepted: true as const }));
  const client = createWorkspaceWsClient({
    store,
    createSocket: () => ws,
    initialProjectId: "p",
    acceptEpoch,
    foreground: false,
  });
  try {
    ws.simulateOpen();
    client.setSubscription("p", []);
    client.setLiveThreads([]);
    const snap = {
      t: "snapshot",
      epoch: "ep",
      seq: 1,
      state: {
        projectId: "p",
        projects: {},
        repositories: {},
        threads: {},
        turns: {},
        permissions: {},
        timeline: {},
        items: {},
      },
    } as const;
    ws.simulateMessage({ ...snap, redirectedFrom: "stale" });
    expect(acceptEpoch).not.toHaveBeenCalled();
    ws.simulateMessage(snap);
    expect(client.workspaceVerified()).toBe(true);
    client.reconnectNow();
    expect(client.workspaceVerified()).toBe(false);
    ws.simulateOpen();
    for (const frame of ws.sent)
      if (frame.t === "subscribe") {
        expect(frame.liveThreads).toEqual([]);
        expect(frame).not.toHaveProperty("lastSeq");
      }
    expect(ws.sent.at(-2)).toEqual({ t: "clientPresence", foreground: false });
    ws.simulateMessage(snap);
    client.setForeground(true);
    expect(ws.sent).toContainEqual({ t: "clientPresence", foreground: true });
    ws.simulateClose();
    expect(client.workspaceVerified()).toBe(false);
  } finally {
    client.dispose();
  }
});
