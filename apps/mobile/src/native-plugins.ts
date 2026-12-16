import type { MobilePlatform } from "@anyprojects/web";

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

export interface GoogleBarcodeScannerModuleInstallProgressEventLike {
  readonly state: number;
  readonly progress?: number;
}

export interface BarcodeScannerPluginLike {
  isSupported?(): Promise<{ readonly supported: boolean }>;
  requestPermissions?(): Promise<{ readonly camera: string }>;
  isGoogleBarcodeScannerModuleAvailable?(): Promise<{ readonly available: boolean }>;
  installGoogleBarcodeScannerModule?(): Promise<void>;
  addListener?(
    eventName: "googleBarcodeScannerModuleInstallProgress",
    listener: (event: GoogleBarcodeScannerModuleInstallProgressEventLike) => void,
  ): Promise<PluginListenerHandleLike> | PluginListenerHandleLike;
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
  ): Promise<void> | Promise<string>;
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
  readonly isPluginAvailable?: (name: string) => boolean;
  readonly Plugins?: Readonly<Record<string, unknown>>;
}

declare global {
  var __CAPACITOR_PLUGINS__: Partial<NativePluginRegistry> | undefined;
  var Capacitor: CapacitorGlobalLike | undefined;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null;
}

function isNativePluginAvailable(pluginNames: readonly string[]): boolean {
  const cap = globalThis.Capacitor;
  if (typeof cap?.isPluginAvailable === "function") {
    return pluginNames.some((name) => cap.isPluginAvailable?.(name) === true);
  }
  if (isRecord(cap?.Plugins)) {
    return pluginNames.some((name) => Boolean(cap?.Plugins?.[name]));
  }
  return false;
}

function adaptSecureStoragePlugin(candidate: unknown): SecureStoragePluginLike | null {
  if (!isRecord(candidate)) {
    return null;
  }
  const getItem = candidate["getItem"];
  const setItem = candidate["setItem"];
  const removeItem = candidate["removeItem"];
  if (
    typeof getItem === "function" &&
    typeof setItem === "function" &&
    typeof removeItem === "function"
  ) {
    const keysFn = candidate["keys"];
    return {
      async get({ key }) {
        const value = await (getItem as (k: string) => Promise<string | null>).call(candidate, key);
        return { value: typeof value === "string" ? value : null };
      },
      async set({ key, value }) {
        await (setItem as (k: string, v: string) => Promise<void>).call(candidate, key, value);
      },
      async remove({ key }) {
        await (removeItem as (k: string) => Promise<void>).call(candidate, key);
      },
      ...(typeof keysFn === "function"
        ? {
            async keys() {
              const items = await (keysFn as () => Promise<readonly string[]>).call(candidate);
              return { value: Array.isArray(items) ? items : [] };
            },
          }
        : {}),
    };
  }
  if (
    typeof candidate["get"] === "function" &&
    typeof candidate["set"] === "function" &&
    typeof candidate["remove"] === "function"
  ) {
    return candidate as unknown as SecureStoragePluginLike;
  }
  return null;
}

function adaptBiometricsPlugin(
  candidate: unknown,
  pluginName?: string,
): BiometricsPluginLike | null {
  if (!isRecord(candidate)) {
    return null;
  }
  const hasNativeBiometricShape =
    typeof candidate["isAvailable"] === "function" &&
    typeof candidate["verifyIdentity"] === "function";
  const checkBiometry = candidate["checkBiometry"];
  const authenticate = candidate["authenticate"];
  const hasBiometricAuthShape =
    typeof checkBiometry === "function" && typeof authenticate === "function";

  const createBiometricAuthAdapter = (): BiometricsPluginLike => ({
    async isAvailable() {
      const res = await (
        checkBiometry as () => Promise<{
          readonly isAvailable?: boolean;
          readonly biometryType?: string | number;
        }>
      ).call(candidate);
      return {
        isAvailable: Boolean(res?.isAvailable),
        ...(res?.biometryType !== undefined ? { biometryType: String(res.biometryType) } : {}),
      };
    },
    async verifyIdentity(options) {
      await (authenticate as (opts?: Record<string, unknown>) => Promise<void>).call(candidate, {
        reason: options.reason,
        ...(options.negativeButtonText ? { cancelTitle: options.negativeButtonText } : {}),
        ...(options.title ? { androidTitle: options.title } : {}),
        ...(options.subtitle ? { androidSubtitle: options.subtitle } : {}),
        allowDeviceCredential: true,
      });
    },
  });

  // Capacitor plugin proxies synthesize functions for arbitrary property lookups, so pick by
  // registered plugin name first instead of letting Capacitor proxies match the wrong adapter.
  if (pluginName === "NativeBiometric") {
    return hasNativeBiometricShape ? (candidate as unknown as BiometricsPluginLike) : null;
  }
  if (pluginName === "BiometricAuthNative" || pluginName === "BiometricAuth") {
    return hasBiometricAuthShape ? createBiometricAuthAdapter() : null;
  }
  if (hasBiometricAuthShape) {
    return createBiometricAuthAdapter();
  }
  if (hasNativeBiometricShape) {
    return candidate as unknown as BiometricsPluginLike;
  }
  return null;
}

function adaptBarcodeScannerPlugin(candidate: unknown): BarcodeScannerPluginLike | null {
  if (!isRecord(candidate) || typeof candidate["scan"] !== "function") {
    return null;
  }
  return candidate as unknown as BarcodeScannerPluginLike;
}

function adaptZeroconfPlugin(candidate: unknown): ZeroconfPluginLike | null {
  if (!isRecord(candidate)) {
    return null;
  }
  const watch = candidate["watch"];
  const unwatch = candidate["unwatch"];
  if (
    typeof watch === "function" &&
    typeof unwatch === "function" &&
    typeof candidate["startDiscovery"] !== "function"
  ) {
    return {
      watch: (options, callback) =>
        (
          watch as (
            opts: { readonly type: string; readonly domain: string },
            cb: (event: ZeroconfServiceEvent) => void,
          ) => Promise<void> | Promise<string>
        ).call(candidate, options, callback),
      unwatch: (options) =>
        (
          unwatch as (opts: { readonly type: string; readonly domain: string }) => Promise<void>
        ).call(candidate, options),
    };
  }
  if (
    typeof watch === "function" ||
    typeof candidate["startDiscovery"] === "function" ||
    typeof candidate["addListener"] === "function"
  ) {
    return candidate as unknown as ZeroconfPluginLike;
  }
  return null;
}

function adaptHapticsPlugin(candidate: unknown): HapticsPluginLike | null {
  if (
    !isRecord(candidate) ||
    typeof candidate["impact"] !== "function" ||
    typeof candidate["notification"] !== "function"
  ) {
    return null;
  }
  return candidate as unknown as HapticsPluginLike;
}

function adaptStatusBarPlugin(candidate: unknown): StatusBarPluginLike | null {
  if (!isRecord(candidate) || typeof candidate["setStyle"] !== "function") {
    return null;
  }
  return candidate as unknown as StatusBarPluginLike;
}

async function resolveModuleAdapter<T>(loader: () => Promise<T | null>): Promise<T | null> {
  try {
    return await loader();
  } catch {
    return null;
  }
}

function getInjectedPlugin<K extends keyof NativePluginRegistry>(
  key: K,
  capacitorPluginNames: readonly string[],
  adapt?: (candidate: unknown, pluginName?: string) => NativePluginRegistry[K] | null,
): NativePluginRegistry[K] | null {
  const override = globalThis.__CAPACITOR_PLUGINS__?.[key];
  if (isRecord(override)) {
    const adapted = adapt ? adapt(override) : (override as NativePluginRegistry[K]);
    if (adapted) {
      return adapted;
    }
  }
  const capPlugins = globalThis.Capacitor?.Plugins;
  if (isRecord(capPlugins)) {
    for (const name of capacitorPluginNames) {
      const candidate = capPlugins[name];
      if (isRecord(candidate)) {
        const adapted = adapt
          ? adapt(candidate, name)
          : (candidate as unknown as NativePluginRegistry[K]);
        if (adapted) {
          return adapted;
        }
      }
    }
  }
  return null;
}

/**
 * Fail-closed secure storage fallback for native Capacitor shells when the native Keychain/Keystore
 * plugin is missing or unavailable.
 */
export function createUnavailableSecureStorageFallback(): SecureStoragePluginLike {
  const fail = (): Promise<never> =>
    Promise.reject(
      new Error("Native secure storage plugin is unavailable in this Capacitor shell"),
    );
  return {
    get: fail,
    set: fail,
    remove: fail,
    keys: fail,
  };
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
  const nativeShell = isNativeCapacitorShell();
  const resolveAsyncPlugin = async <T>(
    override: T | undefined,
    injected: T | null,
    pluginNames: readonly string[],
    loader: () => Promise<T | null>,
    fallback: () => T,
  ): Promise<T> => {
    if (override !== undefined) {
      return override;
    }
    if (injected !== null) {
      return injected;
    }
    if (nativeShell && isNativePluginAvailable(pluginNames)) {
      const loaded = await resolveModuleAdapter(loader);
      if (loaded !== null) {
        return loaded;
      }
    }
    return fallback();
  };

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
    resolveAsyncPlugin(
      overrides.secureStorage,
      getInjectedPlugin(
        "secureStorage",
        ["SecureStoragePlugin", "SecureStorage"],
        adaptSecureStoragePlugin,
      ),
      ["SecureStorage", "SecureStoragePlugin"],
      async () => {
        const mod = await import("@aparajita/capacitor-secure-storage");
        return adaptSecureStoragePlugin(mod.SecureStorage);
      },
      () =>
        nativeShell
          ? createUnavailableSecureStorageFallback()
          : createInMemorySecureStorageFallback(),
    ),
    resolveAsyncPlugin(
      overrides.biometrics,
      getInjectedPlugin(
        "biometrics",
        ["NativeBiometric", "BiometricAuthNative", "BiometricAuth"],
        adaptBiometricsPlugin,
      ),
      ["BiometricAuthNative", "BiometricAuth"],
      async () => {
        const mod = await import("@aparajita/capacitor-biometric-auth");
        return adaptBiometricsPlugin(mod.BiometricAuth, "BiometricAuth");
      },
      createUnavailableBiometricsFallback,
    ),
    resolveAsyncPlugin(
      overrides.barcodeScanner,
      getInjectedPlugin(
        "barcodeScanner",
        ["BarcodeScanner", "MLKitBarcodeScanner"],
        adaptBarcodeScannerPlugin,
      ),
      ["BarcodeScanner", "MLKitBarcodeScanner"],
      async () => {
        const mod = await import("@capacitor-mlkit/barcode-scanning");
        return adaptBarcodeScannerPlugin(mod.BarcodeScanner);
      },
      createUnavailableBarcodeScannerFallback,
    ),
    resolveAsyncPlugin(
      overrides.zeroconf,
      getInjectedPlugin(
        "zeroconf",
        ["ZeroConf", "Zeroconf", "CapacitorZeroconf"],
        adaptZeroconfPlugin,
      ),
      ["ZeroConf", "Zeroconf", "CapacitorZeroconf"],
      async () => {
        const mod = await import("capacitor-zeroconf");
        return adaptZeroconfPlugin(mod.ZeroConf);
      },
      createNoopZeroconfFallback,
    ),
    resolveAsyncPlugin(
      overrides.pushNotifications,
      getInjectedPlugin("pushNotifications", ["PushNotifications"]),
      ["PushNotifications"],
      async () => {
        const mod = await import("@capacitor/push-notifications");
        return mod.PushNotifications as unknown as PushNotificationsPluginLike;
      },
      createNoopPushNotificationsFallback,
    ),
    resolveAsyncPlugin(
      overrides.app,
      getInjectedPlugin("app", ["App"]),
      ["App"],
      async () => {
        const mod = await import("@capacitor/app");
        return mod.App as unknown as AppPluginLike;
      },
      createBrowserAppFallback,
    ),
    resolveAsyncPlugin(
      overrides.network,
      getInjectedPlugin("network", ["Network"]),
      ["Network"],
      async () => {
        const mod = await import("@capacitor/network");
        return mod.Network as unknown as NetworkPluginLike;
      },
      createBrowserNetworkFallback,
    ),
    resolveAsyncPlugin(
      overrides.keyboard,
      getInjectedPlugin("keyboard", ["Keyboard"]),
      ["Keyboard"],
      async () => {
        const mod = await import("@capacitor/keyboard");
        return mod.Keyboard as unknown as KeyboardPluginLike;
      },
      createNoopKeyboardFallback,
    ),
    resolveAsyncPlugin(
      overrides.haptics,
      getInjectedPlugin("haptics", ["Haptics"], adaptHapticsPlugin),
      ["Haptics"],
      async () => {
        const mod = await import("@capacitor/haptics");
        return adaptHapticsPlugin(mod.Haptics);
      },
      createNoopHapticsFallback,
    ),
    resolveAsyncPlugin(
      overrides.statusBar,
      getInjectedPlugin("statusBar", ["StatusBar"], adaptStatusBarPlugin),
      ["StatusBar"],
      async () => {
        const mod = await import("@capacitor/status-bar");
        return adaptStatusBarPlugin(mod.StatusBar);
      },
      createNoopStatusBarFallback,
    ),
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
