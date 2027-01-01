import type { AttachmentStore } from "../attachments.js";
import { type PacedProgressSocket, PacedWebSocketSender } from "../remote/paced-ws-sender.js";
import type { EngineLoginService } from "../runtime/engine-login.js";
import type { PrivilegedCommandService } from "../runtime/privileged-command.js";
import type { FolderTurnLocks } from "../runtime/session-manager.js";
import { authenticateRequest, isClientStillAuthorized, secretOwner } from "./gateway/auth.js";
import { handleCommittedCommand } from "./gateway/broadcasts.js";
import {
  executeAdoptArenaWinner,
  executeDiscardArena,
  handleClientCommand,
} from "./gateway/client-commands.js";
import { handleClientRawMessage } from "./gateway/client-frames.js";
import {
  broadcastLocks,
  releasePreview,
  sendReadiness,
  unindexClientSubscription,
} from "./gateway/client-index.js";
import type { ClientSubscriptionState, DeltaHistoryEntry } from "./gateway/client-state.js";
import { ensureAuthSweepTimer, ensureRemoteHeartbeatTimer } from "./gateway/connections.js";
import {
  enforceHardBackpressure,
  getClientBufferedAmount,
  getClientFlushedBytes,
  sendSerializedFrame,
  writeToClientSocket,
} from "./gateway/delivery.js";
import { type GatewayHooks, GatewayState } from "./gateway/gateway-state.js";
import { createGatewayServer, resolveMediaBaseUrl } from "./gateway/http-server.js";
import { closeAllClientMediaTransfers, flushDeferredMediaReads } from "./gateway/media-e2ee.js";
import { type AddressInfo, type IncomingMessage, WebSocket } from "./gateway/platform.js";
import {
  type DeliveryTransport,
  type EngineLoginView,
  LOCAL_WS_TOKEN_QUERY_PARAM,
  type McpReadiness,
  type PrivilegedSessionView,
  type RemoteAuthContext,
  type SafeModeState,
  type ServerFrame,
  type SystemEvent,
} from "./gateway/protocol.js";
import {
  buildSerializedSnapshotFrame,
  flushGroupStream,
  handleSubscribe,
} from "./gateway/subscriptions.js";
import type {
  AdoptArenaWinnerHandler,
  AdoptWorktreeDecisionHandler,
  CommandAdmissionGuard,
  CoordinatorPromptHandler,
  CreatePullRequestHandler,
  DiscardArenaHandler,
  ResolveElicitationHandler,
  RunVerificationHandler,
  SnapshotExtrasProvider,
  StartArenaHandler,
  SubscriptionPollHandler,
  SyncAndRepairDecisionHandler,
  SystemCommandHandler,
  ThreadDiffHandler,
  UpdateRepositoryVerificationSpecHandler,
  WsGatewayOptions,
} from "./gateway/types.js";
import {
  appendLiveChunk,
  flushMessageToClients,
  getLiveEntryText,
  scheduleFlush,
} from "./gateway/utf16-stream.js";
import type { MediaGatewayBackend } from "./media-ticket.js";
import {
  type RemoteAuthenticator,
  WS_CLOSE_DEVICE_TOKEN_REVOKED,
  WS_CLOSE_DEVICE_TOKEN_REVOKED_REASON,
  WS_CLOSE_REMOTE_AUTH_REQUIRED,
  WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON,
} from "./remote-auth.js";

export type {
  AdoptArenaWinnerHandler,
  AdoptWorktreeDecisionHandler,
  CommandAdmissionGuard,
  CoordinatorPromptHandler,
  CreatePullRequestHandler,
  DiscardArenaHandler,
  ResolveElicitationHandler,
  RunVerificationHandler,
  SnapshotExtras,
  SnapshotExtrasProvider,
  StartArenaHandler,
  SubscriptionPollHandler,
  SyncAndRepairDecisionHandler,
  SystemCommandHandler,
  SystemCommandOutcome,
  ThreadDiffHandler,
  UpdateRepositoryVerificationSpecHandler,
  WsGatewayOptions,
} from "./gateway/types.js";
export { clampUtf16SliceEnd } from "./gateway/utf16-stream.js";

/**
 * WebSocket synchronization gateway implementing docs/04-frontend-sync-and-roadmap.md §1
 * and enforcing Server Invariants I1-I5:
 * - I1: `message.started` is committed & broadcast before any `stream` frame for that `mid`.
 * - I2: Per-connection `sentOff[mid]` pull-flush with `ws.bufferedAmount` conflation.
 * - I3: Tail stream flush strictly precedes `message.completed`; zero `stream` frames after.
 * - I4: UTF-16 code-unit offsets/lengths never split surrogate pairs.
 * - I5: Durable `MessageCompleted` text matches accumulated ephemeral stream text identically.
 */
export class WsGateway {
  readonly epoch: string;
  readonly localWsToken: string;
  readonly attachments?: AttachmentStore;
  private readonly state: GatewayState;
  private readonly subscribedClients: Set<ClientSubscriptionState>;
  private readonly deltaHistory: Map<string, DeltaHistoryEntry[]>;

  constructor(options: WsGatewayOptions) {
    this.state = new GatewayState(options, this, {
      sendFrame: (ws, frame) => this.sendFrame(ws, frame),
      removeClient: (client) => this.removeClient(client),
      handleSubscribe: (...args) => this.handleSubscribe(...args),
      handleClientCommand: (...args) => this.handleClientCommand(...args),
      executeAdoptArenaWinner: (...args) => this.executeAdoptArenaWinner(...args),
      executeDiscardArena: (...args) => this.executeDiscardArena(...args),
      buildSerializedSnapshotFrame: (...args) => this.buildSerializedSnapshotFrame(...args),
    });
    this.epoch = this.state.epoch;
    this.localWsToken = this.state.localWsToken;
    if (this.state.attachments) this.attachments = this.state.attachments;
    this.subscribedClients = this.state.subscribedClients;
    this.deltaHistory = this.state.deltaHistory;
    this.state.unsubscribeQueue = this.state.commandQueue.onCommitted((result) => {
      handleCommittedCommand(this.state, result);
    });
  }

  get port(): number {
    return this.state.listeningPort ?? this.state.requestedPort;
  }

  get baseWsUrl(): string {
    return `ws://${this.state.host}:${this.port}/ws`;
  }

  get wsUrl(): string {
    return `${this.baseWsUrl}?${LOCAL_WS_TOKEN_QUERY_PARAM}=${encodeURIComponent(this.localWsToken)}`;
  }

  get clientCount(): number {
    return this.state.clients.size;
  }

  getActivePreviewPorts(): number[] {
    const ports: number[] = [];
    for (const client of this.state.previewClients) {
      const port = client.preview?.port;
      if (typeof port === "number" && port > 0) {
        ports.push(port);
      }
    }
    return ports;
  }

  setSafeMode(next: SafeModeState): void {
    this.state.safeMode = next;
  }

  setThreadDiffHandler(handler: ThreadDiffHandler): void {
    this.state.getThreadDiffHandler = handler;
  }

  setCreatePullRequestHandler(handler: CreatePullRequestHandler): void {
    this.state.createPullRequestHandler = handler;
  }

  setCoordinatorPromptHandler(handler: CoordinatorPromptHandler): void {
    this.state.coordinatorPromptHandler = handler;
  }

  setStartArenaHandler(handler: StartArenaHandler): void {
    this.state.startArenaHandler = handler;
  }

  setAdoptArenaWinnerHandler(handler: AdoptArenaWinnerHandler): void {
    this.state.adoptArenaWinnerHandler = handler;
  }

  setDiscardArenaHandler(handler: DiscardArenaHandler): void {
    this.state.discardArenaHandler = handler;
  }

  setUpdateRepositoryVerificationSpecHandler(
    handler: UpdateRepositoryVerificationSpecHandler,
  ): void {
    this.state.updateRepositoryVerificationSpecHandler = handler;
  }

  setRunVerificationHandler(handler: RunVerificationHandler): void {
    this.state.runVerificationHandler = handler;
  }

  setAdoptWorktreeHandler(handler: AdoptWorktreeDecisionHandler): void {
    this.state.adoptWorktreeHandler = handler;
  }

  setSyncAndRepairDecisionHandler(handler: SyncAndRepairDecisionHandler): void {
    this.state.syncAndRepairDecisionHandler = handler;
  }

  setRerunDecisionHandler(handler: SyncAndRepairDecisionHandler): void {
    this.state.rerunDecisionHandler = handler;
  }

  setCreateIntegrationTrainPullRequestHandler(handler: AdoptWorktreeDecisionHandler): void {
    this.state.createIntegrationTrainPullRequestHandler = handler;
  }

  setCreateLinkedPullRequestsHandler(handler: AdoptWorktreeDecisionHandler): void {
    this.state.createLinkedPullRequestsHandler = handler;
  }

  setResolveElicitationHandler(handler: ResolveElicitationHandler): void {
    this.state.resolveElicitationHandler = handler;
  }

  setRemoteAuthenticator(authenticator: RemoteAuthenticator | null): void {
    this.state.remoteAuthenticator = authenticator;
  }

  setSystemCommandHandler(handler: SystemCommandHandler): void {
    this.state.systemCommandHandler = handler;
  }

  setSubscriptionPollHandler(handler: SubscriptionPollHandler): void {
    this.state.subscriptionPollHandler = handler;
  }

  setCommandAdmissionGuard(guard: CommandAdmissionGuard): void {
    this.state.commandAdmissionGuard = guard;
  }

  setSnapshotExtrasProvider(provider: SnapshotExtrasProvider): void {
    this.state.snapshotExtrasProvider = provider;
  }

  setSubscribeRefreshHandler(handler: (projectId: string) => void): void {
    this.state.subscribeRefreshHandler = handler;
  }

  setMediaBackend(backend: MediaGatewayBackend | undefined): void {
    this.state.mediaBackend = backend;
  }

  getClientDeliveryTransport(ws: WebSocket): DeliveryTransport | null {
    return this.state.clients.get(ws)?.deliveryTransport ?? null;
  }

  getActiveMediaStreamCount(): number {
    return this.state.activeMediaStreams.size;
  }

  /** Broadcasts a daemon-wide `{ t: "system" }` frame (device & host transport events are local-only). */
  broadcastSystemEvent(event: SystemEvent): void {
    if (this.state.clients.size === 0) {
      return;
    }
    const localOnly =
      event.type === "DeviceTokenIssued" ||
      event.type === "DeviceTokenRevoked" ||
      event.type === "CompanionTransportStatusUpdated";
    let serialized: string | null = null;
    for (const client of Array.from(this.state.clients.values())) {
      if (localOnly && client.authContext.mode !== "local") {
        continue;
      }
      if (client.ws.readyState !== WebSocket.OPEN) {
        continue;
      }
      if (serialized === null) {
        serialized = JSON.stringify({ t: "system", event });
      }
      sendSerializedFrame(this.state, client, serialized);
    }
  }

  /** Immediately closes every connection and active media transfer/stream authenticated by `deviceId`. */
  disconnectDevice(
    deviceId: string,
    code = WS_CLOSE_DEVICE_TOKEN_REVOKED,
    reason = WS_CLOSE_DEVICE_TOKEN_REVOKED_REASON,
  ): number {
    this.state.deviceContextCache.delete(deviceId);
    this.state.mainDb.invalidateDeviceTokenCache?.(deviceId);
    this.state.privileged?.revoke(`device:${deviceId}`);
    this.state.engineLogin?.revoke(`device:${deviceId}`);
    this.state.sharedFiles.revokeDevice(deviceId);
    const deviceStreams = this.state.mediaStreamsByDeviceId.get(deviceId);
    if (deviceStreams) {
      for (const stream of Array.from(deviceStreams)) {
        stream.destroy("device_disconnected");
      }
    }
    const deviceClients = this.state.clientsByDeviceId.get(deviceId);
    if (!deviceClients || deviceClients.size === 0) {
      return 0;
    }
    let closed = 0;
    for (const client of Array.from(deviceClients)) {
      this.removeClient(client);
      try {
        client.ws.close(code, reason);
      } catch {
        client.ws.terminate();
      }
      closed += 1;
    }
    return closed;
  }

  /** Auth contexts of currently connected clients (diagnostics/tests). */
  listClientAuthContexts(): RemoteAuthContext[] {
    return Array.from(this.state.clients.values(), (client) => client.authContext);
  }

  /** Delivery transports of currently connected clients (diagnostics/tests). */
  listClientDeliveryTransports(): DeliveryTransport[] {
    return Array.from(this.state.clients.values(), (client) => client.deliveryTransport);
  }

  /** True when at least one active connection for `deviceId` reported `clientPresence.foreground: true`. */
  isDeviceForeground(deviceId: string): boolean {
    const deviceClients = this.state.clientsByDeviceId.get(deviceId);
    if (!deviceClients || deviceClients.size === 0) {
      return false;
    }
    for (const client of deviceClients) {
      if (client.ws.readyState === WebSocket.OPEN && client.foreground) {
        return true;
      }
    }
    return false;
  }

  /**
   * Attaches a pre-authenticated external socket (e.g. `E2eeCompanionGateway` virtual socket)
   * so snapshot caching, delta replay, pull-conflation, and revocation work identically.
   */
  attachExternalAuthenticatedClient(
    ws: WebSocket,
    authContext: RemoteAuthContext,
    options?: { readonly deliveryTransport?: DeliveryTransport },
  ): () => void {
    if (this.state.closed) {
      try {
        ws.close(1001, "server shutting down");
      } catch {
        ws.terminate();
      }
      return () => undefined;
    }
    const deliveryTransport: DeliveryTransport =
      options?.deliveryTransport ?? (authContext.mode === "local" ? "local" : "e2ee");
    const client = this.registerClientSocket(ws, authContext, {
      deliveryTransport,
      mediaBaseUrl: `http://${this.state.host}:${this.port}`,
    });
    return () => {
      if (this.state.clients.get(ws) === client) {
        this.removeClient(client);
      }
    };
  }

  /** Returns a point-in-time map of active streaming message texts for synchronous snapshot merging. */
  getLiveTextMap(): ReadonlyMap<string, string> {
    const out = new Map<string, string>();
    for (const [mid, entry] of this.state.liveBuffers.entries()) {
      if (!entry.completed) {
        out.set(mid, getLiveEntryText(entry));
      }
    }
    return out;
  }

  getLiveText(messageId: string): string | undefined {
    const entry = this.state.liveBuffers.get(messageId);
    return entry ? getLiveEntryText(entry) : undefined;
  }

  getInflightMessagesForTurn(
    turnId: string,
  ): Array<{ readonly messageId: string; readonly text: string }> {
    const out: Array<{ readonly messageId: string; readonly text: string }> = [];
    for (const entry of this.state.liveBuffers.values()) {
      if (!entry.completed && entry.turnId === turnId) {
        out.push({ messageId: entry.messageId, text: getLiveEntryText(entry) });
      }
    }
    return out;
  }

  /**
   * Registers an in-flight streaming message buffer (called only after `MessageStarted` commits — I1).
   */
  registerLiveMessage(
    messageId: string,
    projectId: string,
    threadId: string,
    turnId: string,
  ): void {
    if (this.state.completedMessages.has(messageId)) {
      return;
    }
    if (!this.state.liveBuffers.has(messageId)) {
      this.state.liveBuffers.set(messageId, {
        messageId,
        projectId,
        threadId,
        turnId,
        chunks: [],
        chunkEnds: [],
        totalLen: 0,
        materialized: "",
        completed: false,
      });
    }
  }

  /**
   * Appends ephemeral stream text for an active message and schedules pull-flush (I2, I4).
   * Silently drops chunks if the message has already completed or was not started (I1, I3).
   */
  appendStreamDelta(messageId: string, projectId: string, threadId: string, chunk: string): void {
    if (chunk.length === 0 || this.state.completedMessages.has(messageId)) {
      return;
    }
    const entry = this.state.liveBuffers.get(messageId);
    if (!entry || entry.completed) {
      return;
    }
    if (entry.projectId !== projectId || entry.threadId !== threadId) {
      return;
    }
    appendLiveChunk(entry, chunk);
    this.state.dirtyLiveBuffers.add(entry);
    scheduleFlush(this.state);
  }

  /** Immediately runs pull-flush across all connected clients for all active messages and deferred E2EE media reads. */
  flushAllStreams(forceIgnoreBackpressure = false): void {
    if (this.state.flushTimer !== null) {
      clearTimeout(this.state.flushTimer);
      this.state.flushTimer = null;
    }
    let hasDeferredWork = false;
    if (this.state.dirtyLiveBuffers.size > 0) {
      const batch = Array.from(this.state.dirtyLiveBuffers);
      this.state.dirtyLiveBuffers.clear();
      for (const entry of batch) {
        if (entry.completed) {
          continue;
        }
        const deferred =
          flushGroupStream(this.state, entry, forceIgnoreBackpressure) ??
          flushMessageToClients(this.state, entry, forceIgnoreBackpressure);
        if (deferred) {
          this.state.dirtyLiveBuffers.add(entry);
          hasDeferredWork = true;
        }
      }
    }
    if (flushDeferredMediaReads(this.state, forceIgnoreBackpressure)) {
      hasDeferredWork = true;
    }
    if (hasDeferredWork && !this.state.closed) {
      scheduleFlush(this.state);
    }
  }

  async start(): Promise<{
    readonly host: string;
    readonly port: number;
    readonly wsUrl: string;
    readonly baseWsUrl: string;
  }> {
    if (this.state.httpServer) {
      return {
        host: this.state.host,
        port: this.port,
        wsUrl: this.wsUrl,
        baseWsUrl: this.baseWsUrl,
      };
    }

    try {
      await this.state.avatars?.sweep();
    } catch (error) {
      console.warn("アバターの孤立ファイルを整理できませんでした", error);
    }
    const { httpServer, wss } = createGatewayServer(this.state);

    wss.on("connection", (ws, req: IncomingMessage) => {
      const auth = authenticateRequest(this.state, req);
      if (!auth.ok) {
        // Browsers cannot read an HTTP 401 on upgrade, so accept and close with an app code.
        ws.close(WS_CLOSE_REMOTE_AUTH_REQUIRED, WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON);
        return;
      }
      const deliveryTransport: DeliveryTransport =
        auth.context.mode === "local" ? "local" : "direct_remote";
      const mediaBaseUrl = resolveMediaBaseUrl(this.state, req, deliveryTransport);
      const client = this.registerClientSocket(ws, auth.context, {
        deliveryTransport,
        mediaBaseUrl,
      });
      void client;
    });

    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(this.state.requestedPort, this.state.host, () => {
        httpServer.off("error", reject);
        const addr = httpServer.address() as AddressInfo | null;
        this.state.listeningPort = addr?.port ?? this.state.requestedPort;
        resolve();
      });
    });

    ensureAuthSweepTimer(this.state);
    ensureRemoteHeartbeatTimer(this.state);

    return { host: this.state.host, port: this.port, wsUrl: this.wsUrl, baseWsUrl: this.baseWsUrl };
  }

  private registerClientSocket(
    ws: WebSocket,
    authContext: RemoteAuthContext,
    transportInfo: {
      readonly deliveryTransport: DeliveryTransport;
      readonly mediaBaseUrl: string;
    },
  ): ClientSubscriptionState {
    ensureAuthSweepTimer(this.state);
    ensureRemoteHeartbeatTimer(this.state);
    const pacedSender = ws instanceof WebSocket ? new PacedWebSocketSender(ws) : null;
    const client: ClientSubscriptionState = {
      ws,
      authContext,
      deliveryTransport: transportInfo.deliveryTransport,
      mediaBaseUrl: transportInfo.mediaBaseUrl,
      mediaTransfers: new Map(),
      pendingMediaOpens: 0,
      pendingFilePreviews: 0,
      pendingHtmlReads: 0,
      scanningInstructions: false,
      inFlightMediaReads: new Set(),
      foreground: false,
      alive: true,
      preview: null,
      subscribed: false,
      excludeArchivedHistory: false,
      projectId: "",
      liveThreads: new Set(),
      sentOff: new Map(),
      lastSentSeq: 0,
      pacedSender,
      backpressureOverSince: null,
      backpressureMinBufferedBytes: 0,
      backpressureLastFlushedBytes: 0,
      heartbeatLastFlushedBytes: 0,
    };
    const onSendProgress = () => {
      this.onClientSendProgress(client);
    };
    if (pacedSender) {
      pacedSender.setOnProgress(onSendProgress);
    } else {
      const progressSocket = ws as unknown as PacedProgressSocket;
      progressSocket.setOnPacedProgress?.(onSendProgress);
    }
    this.state.clients.set(ws, client);
    if (authContext.mode === "remote") {
      let deviceSet = this.state.clientsByDeviceId.get(authContext.deviceId);
      if (!deviceSet) {
        deviceSet = new Set();
        this.state.clientsByDeviceId.set(authContext.deviceId, deviceSet);
      }
      deviceSet.add(client);
    }

    ws.on("pong", () => {
      client.alive = true;
    });

    ws.on("message", (raw) => {
      client.alive = true;
      handleClientRawMessage(this.state, client, raw);
    });

    ws.on("close", () => {
      this.removeClient(client);
    });

    ws.on("error", () => {
      this.removeClient(client);
    });

    return client;
  }

  async close(): Promise<void> {
    clearInterval(this.state.attachmentTimer);
    this.state.sharedFiles.clear();
    if (this.state.closed) {
      return;
    }
    this.state.closed = true;

    if (this.state.flushTimer !== null) {
      clearTimeout(this.state.flushTimer);
      this.state.flushTimer = null;
    }
    if (this.state.authSweepTimer !== null) {
      clearInterval(this.state.authSweepTimer);
      this.state.authSweepTimer = null;
    }
    if (this.state.heartbeatTimer !== null) {
      clearInterval(this.state.heartbeatTimer);
      this.state.heartbeatTimer = null;
    }
    if (this.state.unsubscribeQueue) {
      this.state.unsubscribeQueue();
      this.state.unsubscribeQueue = null;
    }

    for (const stream of Array.from(this.state.activeMediaStreams)) {
      stream.destroy("server_shutdown");
    }
    this.state.activeMediaStreams.clear();
    this.state.mediaStreamsByDeviceId.clear();
    this.state.mediaStreamsByProjectId.clear();
    this.state.mediaStreamsByThreadId.clear();

    for (const client of Array.from(this.state.clients.values())) {
      closeAllClientMediaTransfers(this.state, client);
      releasePreview(this.state, client);
      try {
        client.ws.close(1001, "server shutting down");
      } catch {
        // ignore close errors
      }
    }
    this.state.clients.clear();
    this.state.clientsByDeviceId.clear();
    this.subscribedClients.clear();
    this.state.clientsByProject.clear();
    this.state.clientsByLiveThread.clear();
    this.state.previewClients.clear();
    this.state.dirtyLiveBuffers.clear();
    this.deltaHistory.clear();
    this.state.lastSeqByProject.clear();
    this.state.deviceContextCache.clear();

    if (this.state.wss) {
      const wss = this.state.wss;
      this.state.wss = null;
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    }

    if (this.state.httpServer) {
      const server = this.state.httpServer;
      this.state.httpServer = null;
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }

  private removeClient(client: ClientSubscriptionState): void {
    client.pacedSender?.clear();
    const progressSocket = client.ws as unknown as PacedProgressSocket;
    progressSocket.setOnPacedProgress?.(null);
    closeAllClientMediaTransfers(this.state, client);
    releasePreview(this.state, client);
    unindexClientSubscription(this.state, client);
    this.attachments?.release(client);
    this.state.clients.delete(client.ws);
    if (client.authContext.mode === "remote") {
      const deviceSet = this.state.clientsByDeviceId.get(client.authContext.deviceId);
      if (deviceSet) {
        deviceSet.delete(client);
        if (deviceSet.size === 0) {
          this.state.clientsByDeviceId.delete(client.authContext.deviceId);
        }
      }
    }
  }

  broadcastMcpReadiness(
    projectId: string,
    frame: McpReadiness,
    choose?: (action: "retry" | "continue") => void,
  ) {
    if (frame.phase === "cleared") {
      const previous = this.state.readiness.get(frame.threadId);
      if (previous && previous.frame.turnId !== frame.turnId) return;
      this.state.readiness.delete(frame.threadId);
    } else
      this.state.readiness.set(frame.threadId, { projectId, frame, ...(choose ? { choose } : {}) });
    for (const client of this.state.clientsByLiveThread.get(frame.threadId) ?? [])
      sendReadiness(this.state, client, projectId, frame);
  }

  private onClientSendProgress(client: ClientSubscriptionState): void {
    if (!this.state.clients.has(client.ws)) {
      return;
    }
    const flushed = getClientFlushedBytes(this.state, client.ws, client);
    if (client.backpressureOverSince !== null) {
      const buffered = getClientBufferedAmount(this.state, client.ws, client);
      if (this.state.maxSocketBufferedBytes <= 0 || buffered <= this.state.maxSocketBufferedBytes) {
        client.backpressureOverSince = null;
        client.backpressureMinBufferedBytes = 0;
      } else {
        client.backpressureOverSince = this.state.now.call(this);
        client.backpressureMinBufferedBytes = buffered;
      }
    }
    client.backpressureLastFlushedBytes = flushed;
    if (
      client.pendingSpaceCatalog &&
      getClientBufferedAmount(this.state, client.ws, client) <= this.state.maxSocketBufferedBytes
    ) {
      client.pendingSpaceCatalog = false;
      this.sendFrame(client.ws, {
        t: "threadSummaries",
        summaries: [],
        ...this.state.mainDb.readSpaceCatalogSummaries(),
      });
      broadcastLocks(this.state, new Set([client]), false);
    }
  }

  private sendFrame(ws: WebSocket, frame: ServerFrame): void {
    const client = this.state.clients.get(ws);
    if (client && !isClientStillAuthorized(this.state, client)) {
      return;
    }
    if (ws.readyState !== WebSocket.OPEN) {
      return;
    }
    if (!enforceHardBackpressure(this.state, ws, client)) {
      return;
    }
    writeToClientSocket(this.state, ws, JSON.stringify(frame), client);
  }

  bindFolderLocks(locks: FolderTurnLocks) {
    this.state.folderLocks = locks;
    locks.onChange = () => broadcastLocks(this.state);
  }

  setPrivilegedCommandService(service: PrivilegedCommandService) {
    this.state.privileged = service;
  }
  notifyPrivileged(owner: string, session: PrivilegedSessionView) {
    for (const target of this.state.clients.values()) {
      if (secretOwner(this.state, target) === owner)
        this.sendFrame(target.ws, { t: "privileged.session", session });
    }
  }

  setEngineLogin(service: EngineLoginService) {
    this.state.engineLogin = service;
  }

  notifyEngineLogin(owner: string, session: EngineLoginView) {
    for (const target of this.state.clients.values()) {
      if (secretOwner(this.state, target) === owner)
        this.sendFrame(target.ws, { t: "engineAuth.session", session });
    }
  }

  broadcastReviewGuide({
    projectId,
    repoId,
    prUrl,
  }: {
    projectId: string;
    repoId: string;
    prUrl: string;
  }) {
    for (const client of this.subscribedClients) {
      if (client.subscribed && client.projectId === projectId)
        this.sendFrame(client.ws, { t: "reviewGuide.changed", projectId, repoId, prUrl });
    }
  }

  private handleSubscribe(...args: Parameters<GatewayHooks["handleSubscribe"]>) {
    handleSubscribe(this.state, ...args);
  }

  private buildSerializedSnapshotFrame(
    ...args: Parameters<GatewayHooks["buildSerializedSnapshotFrame"]>
  ) {
    return buildSerializedSnapshotFrame(this.state, ...args);
  }

  private handleClientCommand(...args: Parameters<GatewayHooks["handleClientCommand"]>) {
    return handleClientCommand(this.state, ...args);
  }

  private executeAdoptArenaWinner(...args: Parameters<GatewayHooks["executeAdoptArenaWinner"]>) {
    return executeAdoptArenaWinner(this.state, ...args);
  }

  private executeDiscardArena(...args: Parameters<GatewayHooks["executeDiscardArena"]>) {
    return executeDiscardArena(this.state, ...args);
  }
}
