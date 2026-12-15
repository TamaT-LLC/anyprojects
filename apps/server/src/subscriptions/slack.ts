import type { SlackSubscriptionConfig } from "@anyprojects/contracts";
import { type RawData, WebSocket } from "ws";
import { type ExternalEvent, isRecord, truncateBody } from "./github.js";

export const SLACK_APP_TOKEN_ENV = "ANYPROJECTS_SLACK_APP_TOKEN";
export const SLACK_BOT_TOKEN_ENV = "ANYPROJECTS_SLACK_BOT_TOKEN";
export const SLACK_BOT_USER_ID_ENV = "ANYPROJECTS_SLACK_BOT_USER_ID";
const SLACK_CONNECTIONS_OPEN_URL = "https://slack.com/api/apps.connections.open";
const SLACK_AUTH_TEST_URL = "https://slack.com/api/auth.test";
const SLACK_CONNECT_TIMEOUT_MS = 15_000;

/** A live Socket Mode connection. */
export interface SlackSocket {
  readonly botUserId?: string | null;
  readonly botUserIdResolved?: boolean;
  send(data: string): void;
  close(): void;
}

export interface SlackSocketHandlers {
  /** Raw text frame received from Slack; `socket` is the connection it arrived on (for ACKs). */
  onMessage(data: string, socket: SlackSocket): void;
  /** Called once when an established connection closes (not when `connect` rejects). */
  onClose(reason: string): void;
}

/** Opens a Socket Mode connection. Injectable so tests can push envelopes deterministically. */
export interface SlackConnector {
  connect(appToken: string, handlers: SlackSocketHandlers): Promise<SlackSocket>;
}

async function openSocketModeUrl(appToken: string): Promise<string> {
  const response = await fetch(SLACK_CONNECTIONS_OPEN_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${appToken}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    signal: AbortSignal.timeout(SLACK_CONNECT_TIMEOUT_MS),
  });
  const payload: unknown = await response.json();
  if (!isRecord(payload) || payload.ok !== true || typeof payload.url !== "string") {
    const reason =
      isRecord(payload) && typeof payload.error === "string"
        ? payload.error
        : `HTTP ${response.status}`;
    throw new Error(`apps.connections.open failed: ${reason}`);
  }
  return payload.url;
}

function rawDataToString(data: RawData): string {
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  return Buffer.from(data).toString("utf8");
}

/** Resolves the bot's own Slack user ID via `auth.test` when a bot token is available. */
export async function resolveSlackBotUserId(botToken: string): Promise<string | null> {
  try {
    const response = await fetch(SLACK_AUTH_TEST_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botToken}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      signal: AbortSignal.timeout(SLACK_CONNECT_TIMEOUT_MS),
    });
    const payload: unknown = await response.json();
    if (isRecord(payload) && payload.ok === true && typeof payload.user_id === "string") {
      return payload.user_id;
    }
  } catch {
    // Best-effort: `app_mention` events still work even without `auth.test`.
  }
  return null;
}

/** Creates a Socket Mode connector reading bot identity settings from `env`. */
export function createSlackConnector(env: NodeJS.ProcessEnv = process.env): SlackConnector {
  return {
    async connect(appToken, handlers) {
      const url = await openSocketModeUrl(appToken);
      const botToken = env[SLACK_BOT_TOKEN_ENV]?.trim() || null;
      const configuredBotUserId = env[SLACK_BOT_USER_ID_ENV]?.trim() || null;
      const botUserId =
        configuredBotUserId ?? (botToken ? await resolveSlackBotUserId(botToken) : null);
      const ws = new WebSocket(url);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          ws.terminate();
          reject(new Error("Slack Socket Mode connection timed out"));
        }, SLACK_CONNECT_TIMEOUT_MS);
        timer.unref();
        ws.once("open", () => {
          clearTimeout(timer);
          resolve();
        });
        ws.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      ws.on("error", () => {
        // A `close` event always follows; reconnect is driven from there.
      });
      const socket: SlackSocket = {
        botUserId,
        botUserIdResolved: true,
        send: (data) => ws.send(data),
        close: () => ws.close(),
      };
      ws.on("message", (data) => handlers.onMessage(rawDataToString(data), socket));
      ws.once("close", (code, reason) => {
        handlers.onClose(`closed (${code}${reason.length > 0 ? `: ${reason.toString()}` : ""})`);
      });
      return socket;
    },
  };
}

/** Default connector: `apps.connections.open` over HTTPS, then a `ws` WebSocket. */
export const defaultSlackConnector: SlackConnector = createSlackConnector();

export interface SlackMessageEvent {
  readonly type: "message" | "app_mention";
  readonly channel: string;
  readonly user: string;
  readonly text: string;
  readonly ts: string;
}

export interface ParsedSlackEnvelope {
  readonly envelopeId: string | null;
  readonly type: string;
  readonly botUserId: string | null;
  /** Present only for human `message` / `app_mention` events (bot and subtype messages dropped). */
  readonly event: SlackMessageEvent | null;
}

function extractBotUserId(parsed: Record<string, unknown>, type: string): string | null {
  if (type === "hello") {
    if (typeof parsed.bot_user_id === "string" && parsed.bot_user_id.length > 0) {
      return parsed.bot_user_id;
    }
    if (
      isRecord(parsed.connection_info) &&
      typeof parsed.connection_info.bot_user_id === "string" &&
      parsed.connection_info.bot_user_id.length > 0
    ) {
      return parsed.connection_info.bot_user_id;
    }
    return null;
  }
  if (
    type === "events_api" &&
    isRecord(parsed.payload) &&
    Array.isArray(parsed.payload.authorizations)
  ) {
    for (const auth of parsed.payload.authorizations) {
      if (
        isRecord(auth) &&
        auth.is_bot === true &&
        typeof auth.user_id === "string" &&
        auth.user_id.length > 0
      ) {
        return auth.user_id;
      }
    }
  }
  return null;
}

function parseMessageEvent(payload: unknown): SlackMessageEvent | null {
  if (!isRecord(payload) || !isRecord(payload.event)) {
    return null;
  }
  const event = payload.event;
  if (event.type !== "message" && event.type !== "app_mention") {
    return null;
  }
  if (event.bot_id !== undefined || event.subtype !== undefined) {
    return null;
  }
  if (typeof event.channel !== "string" || typeof event.ts !== "string") {
    return null;
  }
  return {
    type: event.type,
    channel: event.channel,
    user: typeof event.user === "string" ? event.user : "unknown",
    text: typeof event.text === "string" ? event.text : "",
    ts: event.ts,
  };
}

/** Parses a Socket Mode frame; `null` when it is not a JSON object. */
export function parseSlackEnvelope(raw: string): ParsedSlackEnvelope | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) {
    return null;
  }
  const type = typeof parsed.type === "string" ? parsed.type : "";
  return {
    envelopeId: typeof parsed.envelope_id === "string" ? parsed.envelope_id : null,
    type,
    botUserId: extractBotUserId(parsed, type),
    event: type === "events_api" ? parseMessageEvent(parsed.payload) : null,
  };
}

function mentionsBotUser(text: string, botUserId: string | null | undefined): boolean {
  if (!botUserId) {
    return false;
  }
  return text.includes(`<@${botUserId}>`) || text.includes(`<@${botUserId}|`);
}

export function matchesSlackSubscription(
  config: SlackSubscriptionConfig,
  event: SlackMessageEvent,
  botUserId?: string | null,
): boolean {
  if (event.channel !== config.channelId) {
    return false;
  }
  if (
    config.mentionOnly &&
    event.type !== "app_mention" &&
    !mentionsBotUser(event.text, botUserId)
  ) {
    return false;
  }
  const rawKeywords = config.keywords;
  if (!rawKeywords || rawKeywords.length === 0) {
    return true;
  }
  let hasKeyword = false;
  let lowerText: string | null = null;
  for (const rawKeyword of rawKeywords) {
    const keyword = rawKeyword.trim().toLowerCase();
    if (keyword.length === 0) {
      continue;
    }
    hasKeyword = true;
    lowerText ??= event.text.toLowerCase();
    if (lowerText.includes(keyword)) {
      return true;
    }
  }
  return !hasKeyword;
}

export function slackEventToExternal(event: SlackMessageEvent): ExternalEvent {
  const seconds = Number(event.ts);
  return {
    id: event.ts,
    createdAtMs: Number.isFinite(seconds) ? Math.floor(seconds * 1000) : Date.now(),
    dedupeKey: `slack:${event.channel}:${event.ts}`,
    summary: `Slack message in ${event.channel} from ${event.user}`,
    body: truncateBody(event.text),
  };
}
