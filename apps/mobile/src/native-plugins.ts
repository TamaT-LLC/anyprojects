import type { MobilePlatform } from "@anyprojects/web/mobile-bridge.js";

/**
 * Typed structural adapters for Capacitor native plugins.
 *
 * All native modules are resolved dynamically from `globalThis.__CAPACITOR_PLUGINS__`,
 * `globalThis.Capacitor.Plugins`, or indirect `import(...)` so `apps/mobile`
 * builds, typechecks, and runs unit tests cleanly in browsers and CI without native Capacitor
 * binaries installed.
 */

export interface PluginListenerHandleLike {
  remove(): Promise<void> | void;
}

export interface SecureStoragePluginLike {
  get(options: { readonly key: string }): Promise<{ readonly value: string | null }>;
  set(options: { readonly key: string; readonly value: string }): Promise<void>;
  remove(options: { readonly key: string }): Promise<void>;
  keys?(): Promise<{ readonly value: readonly string[] }>;
}

export interface BiometricsPluginLike {
  isAvailable(): Promise<{ readonly isAvailable: boolean; readonly biometryType?: string }>;
  verifyIdentity(options: {
    readonly reason: string;
    readonly title?: string;
    readonly subtitle?: string;
    readonly negativeButtonText?: string;
  }): Promise<void>;
}

export interface BarcodeScanResultLike {
  readonly barcodes: readonly {
    readonly rawValue?: string;
    readonly displayValue?: string;
  }[];
}

export interface BarcodeScannerPluginLike {
  isSupported?(): Promise<{ readonly supported: boolean }>;
  requestPermissions?(): Promise<{ readonly camera: string }>;
  scan(options?: { readonly formats?: readonly string[] }): Promise<BarcodeScanResultLike>;
}

export interface ZeroconfServicePayload {
  readonly name: string;
  readonly type?: string;
  readonly domain?: string;
  readonly hostname?: string;
  readonly port?: number;
  readonly ipv4Addresses?: readonly string[];
  readonly ipv6Addresses?: readonly string[];
  readonly txtRecord?: Readonly<Record<string, string>>;
}

export interface ZeroconfServiceEvent {
  readonly action: "added" | "resolved" | "removed";
  readonly service: ZeroconfServicePayload;
}

export interface ZeroconfPluginLike {
  watch?(
    options: { readonly type: string; readonly domain: string },
    callback: (event: ZeroconfServiceEvent) => void,
  ): Promise<void>;
  unwatch?(options: { readonly type: string; readonly domain: string }): Promise<void>;
  startDiscovery?(options: { readonly type: string; readonly domain?: string }): Promise<void>;
  stopDiscovery?(options?: { readonly type?: string; readonly domain?: string }): Promise<void>;
  addListener?(
    eventName: "serviceFound" | "serviceResolved" | "serviceRemoved",
    listener: (service: ZeroconfServicePayload) => void,
  ): Promise<PluginListenerHandleLike> | PluginListenerHandleLike;
}

export interface PushNotificationSchemaLike {
  readonly id?: string;
  readonly title?: string;
  readonly body?: string;
  readonly data?: Readonly<Record<string, unknown>>;
}

export interface PushNotificationActionLike {
  readonly actionId: string;
  readonly notification: PushNotificationSchemaLike;
}

export type PushPermissionState = "prompt" | "prompt-with-rationale" | "granted" | "denied";

export interface PushNotificationsPluginLike {
  checkPermissions(): Promise<{ readonly receive: PushPermissionState }>;
  requestPermissions(): Promise<{ readonly receive: PushPermissionState }>;
  register(): Promise<void>;
  addListener(
    eventName: "registration",
    listener: (token: { readonly value: string }) => void,
  ): Promise<PluginListenerHandleLike> | PluginListenerHandleLike;
  addListener(
    eventName: "registrationError",
    listener: (error: { readonly error: string }) => void,
  ): Promise<PluginListenerHandleLike> | PluginListenerHandleLike;
  addListener(
    eventName: "pushNotificationReceived",
    listener: (notification: PushNotificationSchemaLike) => void,
  ): Promise<PluginListenerHandleLike> | PluginListenerHandleLike;
  addListener(
    eventName: "pushNotificationActionPerformed",
    listener: (action: PushNotificationActionLike) => void,
  ): Promise<PluginListenerHandleLike> | PluginListenerHandleLike;
}

export interface AppStateLike {
  readonly isActive: boolean;
}

export interface AppUrlOpenEventLike {
  readonly url: string;
}

export interface AppPluginLike {
  getState?(): Promise<AppStateLike>;
  getLaunchUrl?(): Promise<{ readonly url?: string }>;
  addListener(
    eventName: "appStateChange",
    listener: (state: AppStateLike) => void,
  ): Promise<PluginListenerHandleLike> | PluginListenerHandleLike;
  addListener(
    eventName: "appUrlOpen",
    listener: (event: AppUrlOpenEventLike) => void,
  ): Promise<PluginListenerHandleLike> | PluginListenerHandleLike;
}

export interface NetworkStatusLike {
  readonly connected: boolean;
  readonly connectionType: string;
}

export interface NetworkPluginLike {
  getStatus(): Promise<NetworkStatusLike>;
  addListener(
    eventName: "networkStatusChange",
    listener: (status: NetworkStatusLike) => void,
  ): Promise<PluginListenerHandleLike> | PluginListenerHandleLike;
}

export interface KeyboardPluginLike {
  hide?(): Promise<void>;
  addListener?(
    eventName: "keyboardWillShow" | "keyboardDidShow" | "keyboardWillHide" | "keyboardDidHide",
    listener: (info: { readonly keyboardHeight?: number }) => void,
  ): Promise<PluginListenerHandleLike> | PluginListenerHandleLike;
}

export interface HapticsPluginLike {
  impact(options: { readonly style: "LIGHT" | "MEDIUM" | "HEAVY" }): Promise<void>;
  notification(options: { readonly type: "SUCCESS" | "WARNING" | "ERROR" }): Promise<void>;
}

export interface StatusBarPluginLike {
  setStyle(options: { readonly style: "DARK" | "LIGHT" | "DEFAULT" }): Promise<void>;
  setBackgroundColor?(options: { readonly color: string }): Promise<void>;
}

export interface NativePluginRegistry {
  readonly secureStorage: SecureStoragePluginLike;
  readonly biometrics: BiometricsPluginLike;
  readonly barcodeScanner: BarcodeScannerPluginLike;
  readonly zeroconf: ZeroconfPluginLike;
  readonly pushNotifications: PushNotificationsPluginLike;
  readonly app: AppPluginLike;
  readonly network: NetworkPluginLike;
  readonly keyboard: KeyboardPluginLike;
  readonly haptics: HapticsPluginLike;
  readonly statusBar: StatusBarPluginLike;
}

interface CapacitorGlobalLike {
  readonly isNativePlatform?: () => boolean;
  readonly getPlatform?: () => string;
  readonly Plugins?: Readonly<Record<string, unknown>>;
}

declare global {
  var __CAPACITOR_PLUGINS__: Partial<NativePluginRegistry> | undefined;
  var Capacitor: CapacitorGlobalLike | undefined;
}

async function tryDynamicImport<T>(specifier: string, exportName?: string): Promise<T | null> {
  try {
    const moduleId: string = specifier;
    const loaded: unknown = await import(/* @vite-ignore */ moduleId);
    if (!loaded || typeof loaded !== "object") {
      return null;
    }
    const record = loaded as Readonly<Record<string, unknown>>;
    if (exportName && record[exportName] && typeof record[exportName] === "object") {
      return record[exportName] as T;
    }
    if (record["default"] && typeof record["default"] === "object") {
      return record["default"] as T;
    }
    return loaded as T;
  } catch {
    return null;
  }
}

function getInjectedPlugin<K extends keyof NativePluginRegistry>(
  key: K,
  capacitorPluginNames: readonly string[],
): NativePluginRegistry[K] | null {
  const override = globalThis.__CAPACITOR_PLUGINS__?.[key];
  if (override && typeof override === "object") {
    return override as NativePluginRegistry[K];
  }
  const capPlugins = globalThis.Capacitor?.Plugins;
  if (capPlugins && typeof capPlugins === "object") {
    for (const name of capacitorPluginNames) {
      const candidate = capPlugins[name];
      if (candidate && typeof candidate === "object") {
        return candidate as NativePluginRegistry[K];
      }
    }
  }
  return null;
}

/**
 * In-memory secure storage fallback for browser/test execution.
 * Never persists sensitive credentials to `localStorage` or `sessionStorage`.
 */
export function createInMemorySecureStorageFallback(): SecureStoragePluginLike {
  const memory = new Map<string, string>();
  return {
    async get({ key }) {
      return { value: memory.get(key) ?? null };
    },
    async set({ key, value }) {
      memory.set(key, value);
    },
    async remove({ key }) {
      memory.delete(key);
    },
    async keys() {
      return { value: [...memory.keys()] };
    },
  };
}

function createUnavailableBiometricsFallback(): BiometricsPluginLike {
  return {
    async isAvailable() {
      return { isAvailable: false };
    },
    async verifyIdentity() {
      throw new Error("Biometric authentication is not available in this environment");
    },
  };
}

function createUnavailableBarcodeScannerFallback(): BarcodeScannerPluginLike {
  return {
    async isSupported() {
      return { supported: false };
    },
    async requestPermissions() {
      return { camera: "denied" };
    },
    async scan() {
      return { barcodes: [] };
    },
  };
}

function createNoopZeroconfFallback(): ZeroconfPluginLike {
  return {
    async watch() {},
    async unwatch() {},
    async startDiscovery() {},
    async stopDiscovery() {},
  };
}

function createNoopPushNotificationsFallback(): PushNotificationsPluginLike {
  return {
    async checkPermissions() {
      return { receive: "denied" };
    },
    async requestPermissions() {
      return { receive: "denied" };
    },
    async register() {},
    addListener() {
      return { remove() {} };
    },
  };
}

function createBrowserAppFallback(): AppPluginLike {
  return {
    async getState() {
      const hidden = typeof document !== "undefined" ? document.hidden : false;
      return { isActive: !hidden };
    },
    async getLaunchUrl() {
      return typeof window !== "undefined" && window.location?.href
        ? { url: window.location.href }
        : {};
    },
    addListener(eventName, listener) {
      if (eventName === "appStateChange" && typeof document !== "undefined") {
        const stateListener = listener as (state: AppStateLike) => void;
        const onVisibility = () => {
          stateListener({ isActive: !document.hidden });
        };
        document.addEventListener("visibilitychange", onVisibility);
        return {
          remove() {
            document.removeEventListener("visibilitychange", onVisibility);
          },
        };
      }
      return { remove() {} };
    },
  };
}

function createBrowserNetworkFallback(): NetworkPluginLike {
  return {
    async getStatus() {
      const online = typeof navigator !== "undefined" ? navigator.onLine : true;
      return {
        connected: online,
        connectionType: online ? "unknown" : "none",
      };
    },
    addListener(eventName, listener) {
      if (eventName === "networkStatusChange" && typeof window !== "undefined") {
        const onOnline = () => listener({ connected: true, connectionType: "unknown" });
        const onOffline = () => listener({ connected: false, connectionType: "none" });
        window.addEventListener("online", onOnline);
        window.addEventListener("offline", onOffline);
        return {
          remove() {
            window.removeEventListener("online", onOnline);
            window.removeEventListener("offline", onOffline);
          },
        };
      }
      return { remove() {} };
    },
  };
}

function createNoopKeyboardFallback(): KeyboardPluginLike {
  return {
    async hide() {},
    addListener() {
      return { remove() {} };
    },
  };
}

function createNoopHapticsFallback(): HapticsPluginLike {
  return {
    async impact() {},
    async notification() {},
  };
}

function createNoopStatusBarFallback(): StatusBarPluginLike {
  return {
    async setStyle() {},
    async setBackgroundColor() {},
  };
}

export function detectMobilePlatform(): MobilePlatform {
  const capPlatform = globalThis.Capacitor?.getPlatform?.();
  if (capPlatform === "android") {
    return "android";
  }
  if (capPlatform === "ios") {
    return "ios";
  }
  if (typeof navigator !== "undefined" && /android/i.test(navigator.userAgent)) {
    return "android";
  }
  return "ios";
}

export function isNativeCapacitorShell(): boolean {
  if (globalThis.Capacitor?.isNativePlatform?.() === true) {
    return true;
  }
  const platform = globalThis.Capacitor?.getPlatform?.();
  return platform === "ios" || platform === "android";
}

/**
 * Resolves all native Capacitor plugin adapters dynamically with browser/CI-safe fallbacks.
 */
export async function resolveNativePlugins(
  overrides: Partial<NativePluginRegistry> = {},
): Promise<NativePluginRegistry> {
  const [
    secureStorage,
    biometrics,
    barcodeScanner,
    zeroconf,
    pushNotifications,
    app,
    network,
    keyboard,
    haptics,
    statusBar,
  ] = await Promise.all([
    overrides.secureStorage ??
      getInjectedPlugin("secureStorage", ["SecureStoragePlugin", "SecureStorage"]) ??
      (await tryDynamicImport<SecureStoragePluginLike>(
        "@aparajita/capacitor-secure-storage",
        "SecureStorage",
      )) ??
      (await tryDynamicImport<SecureStoragePluginLike>(
        "capacitor-secure-storage-plugin",
        "SecureStoragePlugin",
      )) ??
      createInMemorySecureStorageFallback(),
    overrides.biometrics ??
      getInjectedPlugin("biometrics", ["NativeBiometric", "BiometricAuth"]) ??
      (await tryDynamicImport<BiometricsPluginLike>(
        "capacitor-native-biometric",
        "NativeBiometric",
      )) ??
      (await tryDynamicImport<BiometricsPluginLike>(
        "@aparajita/capacitor-biometric-auth",
        "BiometricAuth",
      )) ??
      createUnavailableBiometricsFallback(),
    overrides.barcodeScanner ??
      getInjectedPlugin("barcodeScanner", ["BarcodeScanner", "MLKitBarcodeScanner"]) ??
      (await tryDynamicImport<BarcodeScannerPluginLike>(
        "@capacitor-mlkit/barcode-scanning",
        "BarcodeScanner",
      )) ??
      createUnavailableBarcodeScannerFallback(),
    overrides.zeroconf ??
      getInjectedPlugin("zeroconf", ["ZeroConf", "Zeroconf", "CapacitorZeroconf"]) ??
      (await tryDynamicImport<ZeroconfPluginLike>("capacitor-zeroconf", "ZeroConf")) ??
      (await tryDynamicImport<ZeroconfPluginLike>("@capacitor-community/mdns", "Mdns")) ??
      createNoopZeroconfFallback(),
    overrides.pushNotifications ??
      getInjectedPlugin("pushNotifications", ["PushNotifications"]) ??
      (await tryDynamicImport<PushNotificationsPluginLike>(
        "@capacitor/push-notifications",
        "PushNotifications",
      )) ??
      createNoopPushNotificationsFallback(),
    overrides.app ??
      getInjectedPlugin("app", ["App"]) ??
      (await tryDynamicImport<AppPluginLike>("@capacitor/app", "App")) ??
      createBrowserAppFallback(),
    overrides.network ??
      getInjectedPlugin("network", ["Network"]) ??
      (await tryDynamicImport<NetworkPluginLike>("@capacitor/network", "Network")) ??
      createBrowserNetworkFallback(),
    overrides.keyboard ??
      getInjectedPlugin("keyboard", ["Keyboard"]) ??
      (await tryDynamicImport<KeyboardPluginLike>("@capacitor/keyboard", "Keyboard")) ??
      createNoopKeyboardFallback(),
    overrides.haptics ??
      getInjectedPlugin("haptics", ["Haptics"]) ??
      (await tryDynamicImport<HapticsPluginLike>("@capacitor/haptics", "Haptics")) ??
      createNoopHapticsFallback(),
    overrides.statusBar ??
      getInjectedPlugin("statusBar", ["StatusBar"]) ??
      (await tryDynamicImport<StatusBarPluginLike>("@capacitor/status-bar", "StatusBar")) ??
      createNoopStatusBarFallback(),
  ]);

  return {
    secureStorage,
    biometrics,
    barcodeScanner,
    zeroconf,
    pushNotifications,
    app,
    network,
    keyboard,
    haptics,
    statusBar,
  };
}
