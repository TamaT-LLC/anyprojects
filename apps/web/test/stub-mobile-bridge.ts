import type { MobilePlatformBridge } from "../src/mobile-bridge.js";

export function makeStubBridge(
  overrides: Partial<MobilePlatformBridge> = {},
): MobilePlatformBridge {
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
