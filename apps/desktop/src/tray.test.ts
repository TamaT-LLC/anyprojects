import { describe, expect, it } from "vitest";
import { makeStatus } from "./test-fixtures.js";
import {
  buildTrayPresentation,
  INITIAL_TRAY_STATE,
  type TrayActionId,
  TrayController,
  type TrayHost,
  type TrayMenuItem,
  type TrayPresentation,
  type TrayState,
} from "./tray.js";

function actions(menu: readonly TrayMenuItem[]) {
  return menu.flatMap((item) => (item.kind === "action" ? [item] : []));
}

function action(menu: readonly TrayMenuItem[], id: TrayActionId) {
  return actions(menu).find((item) => item.id === id);
}

function statusLabels(menu: readonly TrayMenuItem[]): string[] {
  return menu.flatMap((item) => (item.kind === "status" ? [item.label] : []));
}

function online(overrides: Parameters<typeof makeStatus>[0] = {}): TrayState {
  return {
    connection: { kind: "online", status: makeStatus(overrides) },
    update: { kind: "none" },
  };
}

describe("buildTrayPresentation", () => {
  it.each(["ja", "en"] as const)(
    "復元失敗時はオフラインでも再インストールを案内する (%s)",
    (locale) => {
      const update = {
        kind: "available",
        bootVersion: "1.0.0",
        version: "2.0.0",
        manualUpdate: "rollback_failed",
      } as const;
      for (const state of [online(), online({ phase: "draining" }), INITIAL_TRAY_STATE]) {
        const { menu } = buildTrayPresentation({ ...state, update }, locale);
        expect(action(menu, "drain_and_update")).toBeUndefined();
        expect(action(menu, "check_updates")?.enabled).not.toBe(true);
        expect(statusLabels(menu).join(" ")).toContain(
          locale === "ja" ? "再インストール" : "Reinstall",
        );
      }
    },
  );

  it("手動更新ではインストール操作をトレイに出さない", () => {
    const { menu } = buildTrayPresentation(
      { ...online(), update: { kind: "available", version: "2.0.0", manualUpdate: "apt" } },
      "ja",
    );
    expect(action(menu, "drain_and_update")).toBeUndefined();
    expect(
      statusLabels(menu).some((label) => label.includes("v2.0.0") && label.includes("apt")),
    ).toBe(true);
  });
  it.each(["ja", "en"] as const)("App Translocation は移動先だけを案内する (%s)", (locale) => {
    const { menu } = buildTrayPresentation(
      {
        ...online(),
        update: { kind: "available", version: "2.0.0", manualUpdate: "translocated" },
      },
      locale,
    );
    expect(action(menu, "drain_and_update")).toBeUndefined();
    expect(statusLabels(menu).join(" ")).toContain(
      locale === "ja" ? "/Applications に移動" : "Move AnyProjects.app to /Applications",
    );
  });
  it("offers local build actions and shows the idle preference", () => {
    const { menu } = buildTrayPresentation({
      ...online(),
      update: {
        kind: "available",
        version: "1.0.0",
        bootVersion: "1.0.0",
        bootBuildId: "old",
        source: "local_bundle",
        autoApplyLocalBuilds: true,
      },
    });
    expect(action(menu, "drain_and_update")?.label).toContain("Apply New Local Build");
    expect(action(menu, "check_updates")?.enabled).toBe(true);
    expect(action(menu, "toggle_auto")?.label).toContain("✓");
  });
  it("shows active worker count, status line and the fixed menu skeleton", () => {
    const presentation = buildTrayPresentation(
      online({ activeWorkerCount: 2, activeTurnCount: 1, pendingPermissionCount: 0 }),
    );
    expect(presentation.title).toBe("2");
    expect(presentation.badge).toBeNull();
    expect(presentation.severity).toBe("normal");
    expect(presentation.tooltip).toContain("2 active workers");
    expect(statusLabels(presentation.menu)).toContain(
      "Active Workers: 2 · Turns: 1 · Permissions: 0",
    );
    const labels = actions(presentation.menu).map((item) => item.label);
    expect(labels[0]).toBe("Open AnyProjects Window");
    expect(labels).toContain("Quit UI (Keep Daemon Running)");
    expect(labels).toContain("Stop Daemon & Quit");
  });

  it("badges pending permissions and elicitations with attention severity", () => {
    const presentation = buildTrayPresentation(
      online({ pendingPermissionCount: 2, pendingElicitationCount: 1 }),
    );
    expect(presentation.badge).toBe("3");
    expect(presentation.severity).toBe("attention");
    expect(presentation.tooltip).toContain("2 permissions pending");
    expect(presentation.tooltip).toContain("1 question pending");
    expect(statusLabels(presentation.menu)).toContain(
      "Active Workers: 0 · Turns: 0 · Permissions: 2 · Questions: 1",
    );
  });

  it("shows Offline with a Start action when the daemon is unreachable", () => {
    const presentation = buildTrayPresentation({
      connection: { kind: "offline", reason: "ENOENT" },
      update: { kind: "none" },
    });
    expect(presentation.title).toBe("Offline");
    expect(presentation.severity).toBe("offline");
    expect(presentation.tooltip).toContain("ENOENT");
    expect(action(presentation.menu, "start_daemon")).toMatchObject({
      label: "Start Server Daemon",
      enabled: true,
    });
    expect(action(presentation.menu, "restart_daemon")).toBeUndefined();
  });

  it("shows Safe Mode", () => {
    const presentation = buildTrayPresentation(online({ safeMode: true }));
    expect(presentation.title).toBe("Safe Mode");
    expect(presentation.severity).toBe("warning");
    expect(statusLabels(presentation.menu).some((label) => label.startsWith("Safe Mode"))).toBe(
      true,
    );
  });

  it("only enables Drain & Install Update when an update is available", () => {
    const none = buildTrayPresentation(online());
    expect(action(none.menu, "drain_and_update")?.enabled).toBe(false);
    const available = buildTrayPresentation({
      ...online(),
      update: { kind: "available", version: "2.0.0" },
    });
    expect(action(available.menu, "drain_and_update")).toMatchObject({
      label: "Update to v2.0.0 (Drain & Restart)",
      enabled: true,
    });
  });

  it("disables restart while turns are running (restart would interrupt them)", () => {
    const busy = buildTrayPresentation(online({ activeTurnCount: 2 }));
    expect(action(busy.menu, "restart_daemon")).toMatchObject({ enabled: false });
    const idle = buildTrayPresentation(online());
    expect(action(idle.menu, "restart_daemon")).toMatchObject({
      label: "Restart Server Daemon",
      enabled: true,
    });
  });

  it("shows Draining… with Cancel Drain and an explicit force-interrupt action", () => {
    const presentation = buildTrayPresentation(
      online({ phase: "draining", activeTurnCount: 2, drainReason: "update" }),
    );
    expect(presentation.title).toBe("Draining…");
    expect(action(presentation.menu, "cancel_drain")?.enabled).toBe(true);
    expect(action(presentation.menu, "force_interrupt_drain")).toMatchObject({
      label: "Interrupt 2 Active Turns & Finish Drain",
      enabled: true,
    });
    expect(action(presentation.menu, "drain_and_update")).toBeUndefined();
    const ready = buildTrayPresentation(online({ phase: "draining", activeTurnCount: 0 }));
    expect(action(ready.menu, "force_interrupt_drain")?.enabled).toBe(false);
  });

  it("locks update and stop actions while an update is in progress", () => {
    const presentation = buildTrayPresentation({
      ...online({ phase: "draining" }),
      update: { kind: "in_progress", version: "2.0.0", stage: "applying" },
    });
    expect(action(presentation.menu, "drain_and_update")).toMatchObject({
      label: "Updating to v2.0.0… (applying)",
      enabled: false,
    });
    expect(action(presentation.menu, "stop_daemon_and_quit")?.enabled).toBe(false);
  });

  it("starts in a connecting state", () => {
    expect(buildTrayPresentation(INITIAL_TRAY_STATE).tooltip).toContain("connecting");
  });
});

describe("TrayController", () => {
  it("renders on every transition and routes clicks until disposed", () => {
    const renders: TrayPresentation[] = [];
    let click: ((id: TrayActionId) => void) | null = null;
    let destroyed = false;
    const host: TrayHost = {
      render(presentation, onAction) {
        renders.push(presentation);
        click = onAction;
      },
      destroy() {
        destroyed = true;
      },
    };
    const clicked: TrayActionId[] = [];
    const controller = new TrayController(host, (id) => clicked.push(id));
    controller.setStatus(makeStatus({ activeWorkerCount: 1 }));
    controller.setStatus(makeStatus({ phase: "draining", activeTurnCount: 1 }));
    controller.setOffline("socket closed");
    controller.setUpdate({ kind: "available", version: "3.0.0" });
    expect(renders.map((presentation) => presentation.title)).toEqual([
      "…",
      "1",
      "Draining…",
      "Offline",
      "Offline",
    ]);
    expect(controller.current.update).toEqual({ kind: "available", version: "3.0.0" });
    const invoke = (id: TrayActionId) => {
      const handler = click as ((id: TrayActionId) => void) | null;
      handler?.(id);
    };
    invoke("open_window");
    controller.dispose();
    invoke("quit_ui");
    controller.setOffline();
    expect(clicked).toEqual(["open_window"]);
    expect(destroyed).toBe(true);
    expect(renders).toHaveLength(5);
  });

  it("skips redundant native host renders when receiving identical status snapshots", () => {
    let renderCount = 0;
    const host: TrayHost = {
      render() {
        renderCount += 1;
      },
      destroy() {},
    };
    const controller = new TrayController(host, () => undefined);
    expect(renderCount).toBe(1);
    controller.setStatus(makeStatus({ activeWorkerCount: 2 }));
    expect(renderCount).toBe(2);
    controller.setStatus(makeStatus({ activeWorkerCount: 2 }));
    controller.setStatus(makeStatus({ activeWorkerCount: 2 }));
    expect(renderCount).toBe(2);
    controller.setStatus(makeStatus({ activeWorkerCount: 3 }));
    expect(renderCount).toBe(3);
  });

  it("renders host switcher entries and remote-safe menu items when connected to a remote host", () => {
    const presentation = buildTrayPresentation({
      connection: { kind: "offline" },
      update: { kind: "none" },
      hostSwitcher: {
        hosts: [
          {
            id: "local",
            name: "This Mac",
            connected: false,
            attentionCount: 0,
            pendingApprovals: 0,
            pendingQuestions: 0,
            isLocal: true,
            detail: "Local daemon",
          },
          {
            id: "host_1",
            name: "Tanaka Mac mini",
            connected: true,
            attentionCount: 3,
            pendingApprovals: 2,
            pendingQuestions: 1,
            isLocal: false,
            detail: "SSH · tanakamac-mini",
          },
        ],
        activeHostId: "host_1",
        activeHostName: "Tanaka Mac mini",
        isRemote: true,
        tunnelState: "connected",
      },
    });

    expect(presentation.title).toBe("Remote");
    expect(presentation.tooltip).toContain("Tanaka Mac mini");
    expect(action(presentation.menu, "select_host:local")).toMatchObject({
      enabled: true,
    });
    expect(action(presentation.menu, "select_host:host_1")).toMatchObject({
      label: "✓ Tanaka Mac mini (SSH · tanakamac-mini) — 2 approvals · 1 question",
      enabled: false,
    });
    expect(action(presentation.menu, "open_hosts")?.enabled).toBe(true);
    expect(action(presentation.menu, "reconnect_host")?.enabled).toBe(true);
    expect(action(presentation.menu, "stop_daemon_and_quit")).toBeUndefined();
  });
});
it("日本語でトレイの状態と操作を表示する", () => {
  const tray = buildTrayPresentation(online(), "ja");
  expect(action(tray.menu, "open_window")?.label).toBe("AnyProjects を開く");
  expect(tray.tooltip).toContain("承認待ち");
});
