export type PushPlatform = "ios" | "android";

export type PushPrivacyMode = "summary" | "redacted";

export type PushTrustLevel = "trusted" | "untrusted";

export interface EncryptedRoutesHintObject {
  readonly v?: 1;
  readonly hostId?: string;
  readonly iv: string;
  readonly ct: string;
  readonly tag?: string;
}

export type EncryptedRoutesHint = EncryptedRoutesHintObject | string;

export interface PushDispatchRequest {
  readonly hostId: string;
  readonly platform: PushPlatform;
  readonly pushToken: string;
  readonly kind: string;
  readonly privacyMode: PushPrivacyMode;
  readonly title: string;
  readonly body: string;
  readonly projectId: string | null;
  readonly threadId?: string;
  readonly permissionId?: string;
  readonly suggestionId?: string;
  readonly arenaId?: string;
  readonly trustLevel?: PushTrustLevel;
  readonly encryptedRoutesHint?: EncryptedRoutesHint;
}

export type PushDispatchResult =
  | {
      readonly ok: true;
      readonly status: "sent";
      readonly apnsId?: string;
      readonly messageName?: string;
    }
  | {
      readonly ok: false;
      readonly status: "unregistered";
    }
  | {
      readonly ok: false;
      readonly status: "error";
      readonly httpStatus: number;
      readonly reason?: string;
      readonly errorCode?: string;
      readonly retryAfter?: string;
    };

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

const URGENT_KINDS = new Set(["untrusted_approval", "permission_requested", "quota_failover"]);

export function isUrgentPushKind(kind: string): boolean {
  return URGENT_KINDS.has(kind);
}

export function isTrustedPermissionPush(request: PushDispatchRequest): boolean {
  return request.kind === "permission_requested" && request.trustLevel === "trusted";
}

export function isNodeRuntime(): boolean {
  const isWorkers =
    typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
  return !isWorkers && typeof process !== "undefined" && typeof process.versions?.node === "string";
}
