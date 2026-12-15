import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildMobileNavItems,
  formatAttentionBadgeCount,
} from "../src/components/MobileBottomNav.js";
import {
  getMobileBridge,
  isMobileShell,
  type MobilePlatformBridge,
  triggerMobileHaptic,
} from "../src/mobile-bridge.js";

function makeStubBridge(overrides: Partial<MobilePlatformBridge> = {}): MobilePlatformBridge {
  return {
    platform: "ios",
    getHosts: () => [],
    getActiveHostId: () => "host-1",
    getActiveRouteLabel: () => "Tailscale",
    selectHost: () => {},
    scanPairingQr: async () => null,
    removeHost: () => {},
    updateHostSettings: () => {},
    haptic: () => {},
    onDeepLink: () => () => {},
    onHostStateChanged: () => () => {},
    getPushSettings: () => ({
      enabled: true,
      permissions: true,
      taskCompleted: true,
      errors: true,
    }),
    updatePushSettings: () => {},
    ...overrides,
  };
}

describe("mobile-bridge DI accessor", () => {
  afterEach(() => {
    delete (globalThis as { __ANYPROJECTS_MOBILE__?: unknown }).__ANYPROJECTS_MOBILE__;
  });

  it("returns null and false when no mobile shell bridge is injected", () => {
    expect(getMobileBridge()).toBeNull();
    expect(isMobileShell()).toBe(false);
    expect(() => triggerMobileHaptic("light")).not.toThrow();
  });

  it("ignores malformed bridge objects without crashing", () => {
    (globalThis as { __ANYPROJECTS_MOBILE__?: unknown }).__ANYPROJECTS_MOBILE__ = {
      platform: "web",
    };
    expect(getMobileBridge()).toBeNull();
    expect(isMobileShell()).toBe(false);
  });

  it("detects valid iOS/Android bridge and delegates haptics safely", async () => {
    const hapticSpy = vi.fn(async () => {
      throw new Error("haptics unavailable");
    });
    const bridge = makeStubBridge({ platform: "android", haptic: hapticSpy });
    (globalThis as { __ANYPROJECTS_MOBILE__?: MobilePlatformBridge }).__ANYPROJECTS_MOBILE__ =
      bridge;

    expect(isMobileShell()).toBe(true);
    expect(getMobileBridge()?.platform).toBe("android");
    expect(await getMobileBridge()?.getActiveRouteLabel()).toBe("Tailscale");

    expect(() => triggerMobileHaptic("success")).not.toThrow();
    expect(hapticSpy).toHaveBeenCalledWith("success");
  });
});

describe("MobileBottomNav helpers", () => {
  it("builds 4 standard tabs when Hosts tab is hidden and 5 tabs when shown", () => {
    const webItems = buildMobileNavItems({ attentionCount: 0, showHostsTab: false });
    expect(webItems.map((item) => item.id)).toEqual(["chat", "projects", "inbox", "work"]);
    expect(webItems.find((item) => item.id === "inbox")?.badgeCount).toBeUndefined();

    const mobileItems = buildMobileNavItems({ attentionCount: 4, showHostsTab: true });
    expect(mobileItems.map((item) => item.id)).toEqual([
      "chat",
      "projects",
      "inbox",
      "work",
      "hosts",
    ]);
    expect(mobileItems.find((item) => item.id === "inbox")?.badgeCount).toBe(4);
  });

  it("formats attention badge counts cleanly up to 99+", () => {
    expect(formatAttentionBadgeCount(0)).toBe("0");
    expect(formatAttentionBadgeCount(7)).toBe("7");
    expect(formatAttentionBadgeCount(99)).toBe("99");
    expect(formatAttentionBadgeCount(120)).toBe("99+");
  });
});
