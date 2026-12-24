export interface CapacitorConfigLike {
  readonly appId: string;
  readonly appName: string;
  readonly webDir: string;
  readonly ios?: { readonly zoomEnabled?: boolean };
  readonly server?: {
    readonly iosScheme?: string;
    readonly androidScheme?: "http" | "https";
  };
  readonly plugins?: {
    readonly PushNotifications?: {
      readonly presentationOptions: readonly ("badge" | "sound" | "alert")[];
    };
    readonly Keyboard?: {
      readonly resize: "body" | "ionic" | "native" | "none";
      readonly resizeOnFullScreen?: boolean;
    };
  };
}

const config: CapacitorConfigLike = {
  appId: "com.tamat.anyprojects.mobile",
  appName: "AnyProjects",
  webDir: "dist",
  // 初回の拡大後もピンチで縮小できるようにする。
  ios: { zoomEnabled: true },
  server: {
    iosScheme: "capacitor",
    // Android WebView treats http://localhost as a W3C Secure Context (crypto.subtle available)
    // while allowing ws:// LAN E2EE connections without setting allowMixedContent: true.
    androidScheme: "http",
  },
  plugins: {
    PushNotifications: {
      presentationOptions: ["badge", "sound", "alert"],
    },
    Keyboard: {
      resize: "body",
      resizeOnFullScreen: true,
    },
  },
};

export default config;
