import type { DbReader } from "./connection.js";
import type {
  BtwChipItem,
  HtmlArtifactSummary,
  MessageItem,
  PromptAttachment,
  ToolCallItem,
  Turn,
} from "./contracts.js";
import { canFastSubstringMatchJson } from "./event-log.js";
import {
  mapBtwChipRow,
  mapMessage,
  mapToolCall,
  mapTurn,
  parseJsonRecord,
  type RawBtwChipRow,
  type RawMessageRow,
  type RawToolCallRow,
  type RawTurnRow,
} from "./row-mappers.js";

export function readMessageBody(db: DbReader, messageId: string): string | null {
  const row = db.prepareRead(`SELECT text FROM messages WHERE id = ?`).get(messageId) as
    | { text: string }
    | undefined;
  return row ? row.text : null;
}

export function readMessageThreadId(db: DbReader, messageId: string): string | null {
  const row = db.prepareRead(`SELECT thread_id FROM messages WHERE id = ?`).get(messageId) as
    | { thread_id: string }
    | undefined;
  return row ? row.thread_id : null;
}

export function listMessageAttachmentsForThread(
  db: DbReader,
  threadId: string,
): PromptAttachment[] {
  const rows = db
    .prepareRead(
      `SELECT attachments_json FROM messages WHERE thread_id = ? AND attachments_json IS NOT NULL`,
    )
    .all(threadId) as Array<{ attachments_json: string }>;
  const out: PromptAttachment[] = [];
  for (const row of rows) {
    try {
      const parsed: unknown = JSON.parse(row.attachments_json);
      if (Array.isArray(parsed)) {
        out.push(...(parsed as PromptAttachment[]));
      }
    } catch {
      // Ignore malformed attachment JSON
    }
  }
  return out;
}

export function listTurnTriggers(db: DbReader, threadId: string) {
  const rows = db
    .prepareRead("SELECT id, trigger_kind FROM turns WHERE thread_id = ?")
    .all(threadId) as Pick<RawTurnRow, "id" | "trigger_kind">[];
  return new Map(rows.map((row) => [row.id, row.trigger_kind]));
}

export function listMessagesForThread(db: DbReader, threadId: string): MessageItem[] {
  const rows = db
    .prepareRead(`SELECT * FROM messages WHERE thread_id = ? ORDER BY ordinal ASC`)
    .all(threadId) as RawMessageRow[];
  return rows.map(mapMessage);
}

export function hasMultipleMessagesForThread(db: DbReader, threadId: string): boolean {
  const row = db
    .prepareRead(`SELECT 1 AS found FROM messages WHERE thread_id = ? LIMIT 1 OFFSET 1`)
    .get(threadId) as { found: number } | undefined;
  return row !== undefined;
}

export function listRecentMessageExcerptsForThread(
  db: DbReader,
  threadId: string,
  limit: number,
  maxChars: number,
): Array<{
  readonly id: string;
  readonly role: MessageItem["role"];
  readonly status: MessageItem["status"];
  readonly excerpt: string;
}> {
  const safeMaxChars = Math.max(0, Math.floor(maxChars));
  const prefixChars = safeMaxChars + 1;
  // Every Unicode code point occupies 1–2 UTF-16 code units and at most 4 UTF-8 bytes, so
  // checking for NUL bytes within the first `prefixChars * 4` bytes bounds I/O while falling
  // back to full `text` whenever SQLite `substr()` would otherwise stop at an embedded NUL.
  const nulCheckBytes = Math.min(prefixChars * 4, 2_147_483_647);
  const rows = db
    .prepareRead(
      `SELECT id, role, status,
              CASE
                WHEN instr(substr(CAST(text AS BLOB), 1, ?), X'00') > 0 THEN text
                ELSE substr(text, 1, ?)
              END AS text_prefix
       FROM messages
       WHERE thread_id = ?
       ORDER BY ordinal DESC
       LIMIT ?`,
    )
    .all(nulCheckBytes, prefixChars, threadId, limit) as Array<{
    id: string;
    role: MessageItem["role"];
    status: MessageItem["status"];
    text_prefix: string;
  }>;
  const out = new Array<{
    readonly id: string;
    readonly role: MessageItem["role"];
    readonly status: MessageItem["status"];
    readonly excerpt: string;
  }>(rows.length);
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[rows.length - 1 - i];
    if (!row) continue;
    out[i] = {
      id: row.id,
      role: row.role,
      status: row.status,
      excerpt:
        row.text_prefix.length > safeMaxChars
          ? `${row.text_prefix.slice(0, safeMaxChars)}…`
          : row.text_prefix,
    };
  }
  return out;
}

export function listToolCallsForThread(db: DbReader, threadId: string): ToolCallItem[] {
  const rows = db
    .prepareRead(`SELECT * FROM tool_calls WHERE thread_id = ? ORDER BY ordinal ASC`)
    .all(threadId) as RawToolCallRow[];
  return rows.map(mapToolCall);
}

export function reconstructThreadHistoryUpToSeq(
  db: DbReader,
  projectId: string,
  threadId: string,
  maxSeq: number,
): {
  readonly messages: MessageItem[];
  readonly toolCalls: ToolCallItem[];
  readonly htmlArtifacts: HtmlArtifactSummary[];
} {
  const htmlArtifacts: HtmlArtifactSummary[] = [];
  const messagesById = new Map<string, { ordinal: number; item: MessageItem }>();
  const toolCallsById = new Map<string, { ordinal: number; item: ToolCallItem }>();
  const rows = db
    .prepareRead(
      `SELECT event_type, payload_json, created_at
       FROM event_log
       WHERE project_id = ? AND seq <= ?
         AND event_type IN (
           'MessageStarted',
           'MessageCompleted',
           'MessageModelResolved',
           'MessageInterrupted',
           'HtmlArtifactPresented','TurnRequested',
           'ToolCallStarted',
           'ToolCallUpdated',
           'ToolCallCompleted'
         )
       ORDER BY seq ASC`,
    )
    .all(projectId, maxSeq) as Array<{
    event_type: string;
    payload_json: string;
    created_at: number;
  }>;

  const fastMatch = canFastSubstringMatchJson(threadId);

  for (const row of rows) {
    if (fastMatch && !row.payload_json.includes(threadId)) {
      continue;
    }
    const parsed = parseJsonRecord(row.payload_json);
    if (!parsed) {
      continue;
    }
    switch (row.event_type) {
      case "MessageStarted": {
        const item = parsed["item"] as MessageItem | undefined;
        const ordinal = typeof parsed["ordinal"] === "number" ? parsed["ordinal"] : 0;
        if (item && item.threadId === threadId) {
          messagesById.set(item.id, { ordinal, item });
        }
        break;
      }
      case "MessageModelResolved": {
        const id = parsed["messageId"],
          model = parsed["model"];
        if (
          parsed["threadId"] === threadId &&
          typeof id === "string" &&
          typeof model === "string"
        ) {
          const entry = messagesById.get(id);
          if (entry && entry.item.model !== model) entry.item = { ...entry.item, model };
        }
        break;
      }
      case "MessageCompleted": {
        if (parsed["threadId"] !== threadId || typeof parsed["messageId"] !== "string") {
          break;
        }
        const entry = messagesById.get(parsed["messageId"]);
        if (entry) {
          entry.item = {
            ...entry.item,
            ...(typeof parsed["model"] === "string" ? { model: parsed["model"] } : {}),
            text: typeof parsed["text"] === "string" ? parsed["text"] : entry.item.text,
            status: "complete",
          };
        }
        break;
      }
      case "MessageInterrupted": {
        if (parsed["threadId"] !== threadId || typeof parsed["messageId"] !== "string") {
          break;
        }
        const entry = messagesById.get(parsed["messageId"]);
        if (entry) {
          entry.item = {
            ...entry.item,
            text: typeof parsed["text"] === "string" ? parsed["text"] : entry.item.text,
            status: "interrupted",
          };
        }
        break;
      }
      case "TurnRequested": {
        const turn = parsed["turn"] as Turn | undefined;
        const ref = parsed["surfaceSubmission"] as
          | { surfaceId: string; revision: number }
          | undefined;
        if (ref && turn?.threadId === threadId) {
          for (const [index, item] of htmlArtifacts.entries()) {
            if (item.surfaceId === ref.surfaceId)
              htmlArtifacts[index] = { ...item, submittedRevision: ref.revision };
          }
        }
        break;
      }
      case "HtmlArtifactPresented": {
        const item = parsed["item"] as HtmlArtifactSummary | undefined;
        if (item?.threadId === threadId) htmlArtifacts.push(item);
        break;
      }
      case "ToolCallStarted": {
        const item = parsed["item"] as ToolCallItem | undefined;
        const ordinal = typeof parsed["ordinal"] === "number" ? parsed["ordinal"] : 0;
        if (item && item.threadId === threadId) {
          toolCallsById.set(item.id, {
            ordinal,
            item: {
              ...item,
              failureAttribution: item.failureAttribution ?? null,
              outputSummary: item.outputSummary ?? null,
            },
          });
        }
        break;
      }
      case "ToolCallUpdated": {
        if (parsed["threadId"] !== threadId || typeof parsed["toolCallId"] !== "string") {
          break;
        }
        const entry = toolCallsById.get(parsed["toolCallId"]);
        if (entry) {
          entry.item = {
            ...entry.item,
            ...(typeof parsed["toolName"] === "string" ? { toolName: parsed["toolName"] } : {}),
            ...(typeof parsed["toolKind"] === "string" ? { toolKind: parsed["toolKind"] } : {}),
            ...(typeof parsed["inputSummary"] === "string"
              ? { inputSummary: parsed["inputSummary"] }
              : {}),
          };
        }
        break;
      }
      case "ToolCallCompleted": {
        if (parsed["threadId"] !== threadId || typeof parsed["toolCallId"] !== "string") {
          break;
        }
        const entry = toolCallsById.get(parsed["toolCallId"]);
        if (entry) {
          const st = parsed["status"];
          entry.item = {
            ...entry.item,
            status:
              st === "completed" || st === "failed" || st === "cancelled" ? st : entry.item.status,
            failureAttribution:
              (parsed["failureAttribution"] as ToolCallItem["failureAttribution"]) ?? null,
            outputSummary:
              typeof parsed["outputSummary"] === "string" ? parsed["outputSummary"] : null,
            outputBlobSha256:
              typeof parsed["outputBlobSha256"] === "string" || parsed["outputBlobSha256"] === null
                ? parsed["outputBlobSha256"]
                : entry.item.outputBlobSha256,
            ...(typeof parsed["toolName"] === "string" ? { toolName: parsed["toolName"] } : {}),
            ...(typeof parsed["toolKind"] === "string" ? { toolKind: parsed["toolKind"] } : {}),
            ...(typeof parsed["inputSummary"] === "string"
              ? { inputSummary: parsed["inputSummary"] }
              : {}),
          };
        }
        break;
      }
    }
  }

  const messages = [...messagesById.values()]
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((entry) => ({ ...entry.item, ordinal: entry.ordinal }));
  const exists = db.prepareRead("SELECT 1 FROM blobs WHERE sha256 = ?");
  const toolCalls = [...toolCallsById.values()]
    .sort((a, b) => a.ordinal - b.ordinal)
    .map(({ item, ordinal }) => ({
      ...item,
      ordinal,
      outputBlobSha256:
        item.outputBlobSha256 && exists.get(item.outputBlobSha256) ? item.outputBlobSha256 : null,
    }));
  return {
    messages,
    toolCalls,
    htmlArtifacts: htmlArtifacts.sort((a, b) => a.ordinal - b.ordinal),
  };
}

export function listTurnsForThread(
  db: DbReader,
  threadId: string,
  fromMessageOrdinal: number,
): Turn[] {
  const rows = (
    fromMessageOrdinal > 0
      ? db
          .prepareRead(
            `SELECT t.*
             FROM (
               SELECT DISTINCT turn_id FROM messages WHERE thread_id = ? AND ordinal >= ?
             ) m
             INNER JOIN turns t ON t.id = m.turn_id
             WHERE t.thread_id = ?
             ORDER BY t.started_at ASC, t.rowid ASC`,
          )
          .all(threadId, fromMessageOrdinal, threadId)
      : db
          .prepareRead(`SELECT * FROM turns WHERE thread_id = ? ORDER BY started_at ASC`)
          .all(threadId)
  ) as RawTurnRow[];
  return rows.map(mapTurn);
}

export function getFirstUserMessageTextForTurn(
  db: DbReader,
  threadId: string,
  turnId: string,
): string | null {
  const row = db
    .prepareRead(
      `SELECT text
       FROM messages
       WHERE thread_id = ? AND turn_id = ? AND role = 'user'
       ORDER BY ordinal ASC
       LIMIT 1`,
    )
    .get(threadId, turnId) as { text: string } | undefined;
  return row ? row.text : null;
}

export function getLatestEndCheckpointRefForThread(db: DbReader, threadId: string): string | null {
  const row = db
    .prepareRead(
      `SELECT end_checkpoint_ref
       FROM turns
       WHERE thread_id = ? AND end_checkpoint_ref IS NOT NULL
       ORDER BY started_at DESC, rowid DESC
       LIMIT 1`,
    )
    .get(threadId) as { end_checkpoint_ref: string } | undefined;
  return row?.end_checkpoint_ref ?? null;
}

export function listBtwChips(db: DbReader, threadId?: string): BtwChipItem[] {
  const rows = (
    threadId !== undefined
      ? db
          .prepareRead(`SELECT * FROM btw_chips WHERE thread_id = ? ORDER BY ordinal ASC`)
          .all(threadId)
      : db.prepareRead(`SELECT * FROM btw_chips ORDER BY ordinal ASC`).all()
  ) as RawBtwChipRow[];
  return rows.map(mapBtwChipRow);
}
