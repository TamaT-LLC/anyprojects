import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type ContextBridgeLike,
  createDesktopBridge,
  DESKTOP_BRIDGE_GLOBAL,
  DESKTOP_IPC_CHANNELS,
  type DesktopNavigateRequest,
  type DesktopStatusPayload,
  exposeDesktopBridge,
  HTML_FRAME_GUARD_ARG,
  htmlFrameGuarded,
  type IpcRendererLike,
  rendererSandboxed,
} from "./preload.js";
import { makeStatus } from "./test-fixtures.js";

function createFakeIpc() {
  const invoked: { channel: string; args: unknown[] }[] = [];
  const listeners = new Map<string, Set<(event: unknown, payload: unknown) => void>>();
  let nextResult: unknown = { ok: true };

  const ipc: IpcRendererLike = {
    async invoke(channel, ...args) {
      invoked.push({ channel, args });
      return nextResult;
    },
    on(channel, listener) {
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(listener);
    },
    removeListener(channel, listener) {
      listeners.get(channel)?.delete(listener);
    },
  };

  return {
    ipc,
    invoked,
    listeners,
    setNextResult(value: unknown) {
      nextResult = value;
    },
    emit(channel: string, payload: unknown) {
      for (const listener of listeners.get(channel) ?? []) {
        listener({}, payload);
      }
    },
  };
}

describe("preload desktop bridge", () => {
  it("forwards typed IPC invocations and event subscriptions", async () => {
    const fake = createFakeIpc();
    const bridge = createDesktopBridge(fake.ipc);

    const statusPayload: DesktopStatusPayload = {
      daemon: makeStatus({ activeWorkerCount: 2 }),
      online: true,
      update: { kind: "available", version: "2.0.0" },
    };
    fake.setNextResult(statusPayload);
    await expect(bridge.getStatus()).resolves.toEqual(statusPayload);

    fake.setNextResult({ cancelled: false, paths: ["/tmp/repo-a"] });
    await expect(
      bridge.pickRepositoryDirectories({
        defaultPath: "/tmp",
        multiple: true,
        title: "Select repository or folder",
      }),
    ).resolves.toEqual({ cancelled: false, paths: ["/tmp/repo-a"] });

    fake.setNextResult({ ok: true });
    await bridge.checkForUpdates();
    await bridge.setAutoApplyLocalBuilds(false);
    await bridge.setUnsavedDraftState?.(true);
    await expect(bridge.drainAndInstallUpdate()).resolves.toEqual({ ok: true });
    await expect(bridge.cancelDrain()).resolves.toEqual({ ok: true });
    await expect(bridge.forceInterruptAndDrain("manual")).resolves.toEqual({ ok: true });

    expect(Object.getOwnPropertyDescriptor(fake.invoked[1]?.args[0], "title")?.get).toBeUndefined();
    expect(fake.invoked).toEqual([
      { channel: DESKTOP_IPC_CHANNELS.getStatus, args: [] },
      {
        channel: DESKTOP_IPC_CHANNELS.pickRepositoryDirectories,
        args: [{ defaultPath: "/tmp", multiple: true, title: "Select repository or folder" }],
      },
      { channel: DESKTOP_IPC_CHANNELS.checkForUpdates, args: [] },
      { channel: DESKTOP_IPC_CHANNELS.setAutoApplyLocalBuilds, args: [false] },
      { channel: DESKTOP_IPC_CHANNELS.setUnsavedDraftState, args: [true] },
      { channel: DESKTOP_IPC_CHANNELS.drainAndInstallUpdate, args: [] },
      { channel: DESKTOP_IPC_CHANNELS.cancelDrain, args: [] },
      { channel: DESKTOP_IPC_CHANNELS.forceInterruptAndDrain, args: ["manual"] },
    ]);

    const statuses: DesktopStatusPayload[] = [];
    const navigates: DesktopNavigateRequest[] = [];
    const stopStatus = bridge.onStatus((payload) => statuses.push(payload));
    const stopNavigate = bridge.onNavigate((payload) => navigates.push(payload));

    const nav: DesktopNavigateRequest = { projectId: "p1", threadId: "t1", notificationId: "n1" };
    fake.emit(DESKTOP_IPC_CHANNELS.status, statusPayload);
    fake.emit(DESKTOP_IPC_CHANNELS.navigate, nav);
    stopStatus();
    stopNavigate();
    fake.emit(DESKTOP_IPC_CHANNELS.status, statusPayload);
    fake.emit(DESKTOP_IPC_CHANNELS.navigate, nav);

    expect(statuses).toEqual([statusPayload]);
    expect(navigates).toEqual([nav]);
    expect(fake.listeners.get(DESKTOP_IPC_CHANNELS.status)?.size).toBe(0);
    expect(fake.listeners.get(DESKTOP_IPC_CHANNELS.navigate)?.size).toBe(0);

    const hostsEvents: unknown[] = [];
    let openHostsCount = 0;
    const stopHosts = bridge.onHostsChanged((snapshot) => hostsEvents.push(snapshot));
    const stopOpenHosts = bridge.onOpenHostsManager(() => {
      openHostsCount += 1;
    });

    fake.setNextResult({ hosts: [], activeHostId: "local", endpoint: {}, snapshotSeq: 1 });
    await bridge.getHosts();
    await bridge.selectHost("host_1");
    await bridge.selectConnectedHost("host_1", 7);
    expect(fake.invoked.at(-1)).toEqual({
      channel: DESKTOP_IPC_CHANNELS.selectConnectedHost,
      args: ["host_1", 7],
    });
    for (const action of [
      "getLocalWsToken",
      "getHostEndpoint",
      "connectHost",
      "disconnectHost",
      "reconnectHost",
    ] as const) {
      await bridge[action]("host_1");
      expect(fake.invoked.at(-1)).toEqual({
        channel: DESKTOP_IPC_CHANNELS[action],
        args: ["host_1"],
      });
    }
    await bridge.upsertHost({
      name: "Mini",
      transport: { kind: "ws", wsUrl: "wss://mini.tail.ts.net/ws" },
    });
    await bridge.removeHost("host_1");
    await bridge.reconnectHost();

    fake.emit(DESKTOP_IPC_CHANNELS.hostsChanged, { snapshotSeq: 2 });
    fake.emit(DESKTOP_IPC_CHANNELS.openHostsManager, {});
    stopHosts();
    stopOpenHosts();
    fake.emit(DESKTOP_IPC_CHANNELS.hostsChanged, { snapshotSeq: 3 });

    expect(hostsEvents).toEqual([{ snapshotSeq: 2 }]);
    expect(openHostsCount).toBe(1);
    expect(fake.invoked.map((entry) => entry.channel)).toContain(DESKTOP_IPC_CHANNELS.selectHost);
    expect(fake.invoked.map((entry) => entry.channel)).toContain(DESKTOP_IPC_CHANNELS.upsertHost);
    expect(fake.invoked.map((entry) => entry.channel)).toContain(DESKTOP_IPC_CHANNELS.removeHost);
    expect(fake.invoked.map((entry) => entry.channel)).toContain(
      DESKTOP_IPC_CHANNELS.reconnectHost,
    );
  });

  it("exposes the bridge on the configured global key", () => {
    const fake = createFakeIpc();
    const exposed = new Map<string, unknown>();
    const contextBridge: ContextBridgeLike = {
      exposeInMainWorld(key, api) {
        exposed.set(key, api);
      },
    };
    const bridge = exposeDesktopBridge(contextBridge, fake.ipc);
    expect(exposed.get(DESKTOP_BRIDGE_GLOBAL)).toBe(bridge);
  });

  it("keeps preload.ts free of Node built-in imports", () => {
    const preloadSource = readFileSync(path.join(import.meta.dirname, "preload.ts"), "utf8");
    expect(preloadSource).not.toMatch(/from\s+["']node:/);
    expect(preloadSource).not.toMatch(/\brequire\s*\(/);
  });
});

it("レンダラーのサンドボックス無効化を検出する", () => {
  const runtime = { sandboxed: true, argv: [], env: {} };
  expect(rendererSandboxed(runtime)).toBe(true);
  expect(rendererSandboxed({ ...runtime, sandboxed: false })).toBe(false);
  expect(rendererSandboxed({ ...runtime, argv: ["--no-sandbox"] })).toBe(false);
  expect(rendererSandboxed({ ...runtime, argv: ["--anyprojects-unsafe-renderer"] })).toBe(false);
  for (const value of ["1", "yes", " true ", "2", "false"])
    expect(rendererSandboxed({ ...runtime, env: { ELECTRON_DISABLE_SANDBOX: value } })).toBe(false);
  for (const value of ["0", " 0 ", "", "   "])
    expect(rendererSandboxed({ ...runtime, env: { ELECTRON_DISABLE_SANDBOX: value } })).toBe(true);
});

it("通知を受けた macOS のサンドボックス内だけで HTML 遷移防御を公開する", () => {
  const runtime = { platform: "darwin", sandboxed: true, argv: [HTML_FRAME_GUARD_ARG], env: {} };
  expect(htmlFrameGuarded(runtime)).toBe(true);
  for (const platform of ["win32", "linux"])
    expect(htmlFrameGuarded({ ...runtime, platform })).toBe(false);
  expect(htmlFrameGuarded({ ...runtime, argv: [] })).toBe(false);
  expect(htmlFrameGuarded({ ...runtime, sandboxed: false })).toBe(false);
  expect(
    htmlFrameGuarded({ ...runtime, argv: [HTML_FRAME_GUARD_ARG, "--anyprojects-unsafe-renderer"] }),
  ).toBe(false);
});
