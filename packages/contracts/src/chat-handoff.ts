import type { MessageItem, Thread, TimelineItem } from "./domain.js";

const LIMIT = 20_000;
const GAP = "\n\n[… conversation omitted …]\n\n";

export function isChatHandoffMessage(
  item: TimelineItem | undefined,
  start: number,
): item is MessageItem {
  return (
    item?.kind === "message" &&
    (item.ordinal ?? 0) >= start &&
    (item.role === "user" || item.role === "assistant") &&
    Boolean(item.text.trim() || item.attachments?.length)
  );
}

function block(message: MessageItem) {
  const names = message.attachments?.map((a) => a.name.split(/[\\/]/).at(-1)).join(", ");
  return `${message.role === "user" ? "User" : "Assistant"}: ${message.text.trim()}${names ? `\nAttachments: ${names}` : ""}`;
}

function prefix(value: string, length: number) {
  return value.slice(0, length).replace(/[\uD800-\uDBFF]$/, "");
}

// 最初の依頼と直近の経緯を優先し、UTF-16 のサロゲートペアを分断しない。
function transcript(messages: readonly MessageItem[]) {
  let tail = "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message) continue;
    const part = block(message);
    const rest = tail ? `\n\n${tail}` : "";
    if (part.length + rest.length <= LIMIT) {
      tail = part + rest;
      continue;
    }
    const first = messages.find((m) => m.role === "user") ?? messages[0];
    const start = prefix(first ? block(first) : "", LIMIT / 3);
    const end = (part + rest)
      .slice(-(LIMIT - GAP.length - start.length))
      .replace(/^[\uDC00-\uDFFF]/, "");
    return start + GAP + end;
  }
  return tail;
}

export function chatHandoffPrompt(
  chat: Thread,
  items: readonly (TimelineItem | undefined)[],
  files: readonly string[] = [],
): string | undefined {
  const messages = items.filter((item): item is MessageItem =>
    isChatHandoffMessage(item, chat.chatContextStart ?? 0),
  );
  if (!messages.length) return undefined;
  return [
    `[Chat Handoff] ${prefix(chat.title.trim(), 256)} (chat: ${chat.id})`,
    ...(files.length
      ? [`Chat workspace files (chats/${chat.id}/workspace): ${files.join(", ")}`]
      : []),
    transcript(messages),
    "Coordinator, take over from this Chat context and proceed in this project.",
  ].join("\n\n");
}
