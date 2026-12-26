import type {
  EngineId,
  PermissionStatus,
  Thread,
  ThreadConflictInfo,
  ThreadStatus,
  ToolCallStatus,
  TurnStatus,
} from "@anyprojects/contracts";
import { Show } from "solid-js";
import antigravityIcon from "../assets/providers/antigravity.png";
import claudeIcon from "../assets/providers/claude.png";
import grokIcon from "../assets/providers/grok.png";
import openaiIcon from "../assets/providers/openai.png";
import { t as tr } from "../i18n/index.js";
import { Badge, type BadgeProps } from "./ui/index.js";

export interface EngineMeta {
  readonly id: EngineId;
  readonly label: string;
  readonly shortLabel: string;
  readonly tone: NonNullable<BadgeProps["tone"]>;
  readonly icon: string;
}

export const ENGINE_META: Record<EngineId, EngineMeta> = {
  claude: {
    id: "claude",
    label: "Claude Code",
    shortLabel: "claude",
    tone: "privileged",
    icon: claudeIcon,
  },
  codex: {
    id: "codex",
    label: "OpenAI Codex",
    shortLabel: "codex",
    tone: "success",
    icon: openaiIcon,
  },
  antigravity: {
    id: "antigravity",
    label: "Antigravity",
    shortLabel: "agy",
    tone: "accent",
    icon: antigravityIcon,
  },
  grok: {
    id: "grok",
    label: "Grok Build",
    shortLabel: "grok",
    tone: "neutral",
    icon: grokIcon,
  },
};

export function ProviderIcon(props: { engine: EngineId; size?: number }) {
  return (
    <span class="inline-flex shrink-0 overflow-hidden">
      {/* 公式のBlossomは中央の半分にロゴがあり、周囲は透明な余白。 */}
      <img
        data-provider-icon={props.engine}
        src={ENGINE_META[props.engine].icon}
        width={props.size ?? 16}
        height={props.size ?? 16}
        decoding="async"
        class="select-none"
        classList={{ "scale-200": props.engine === "codex" }}
        alt=""
        aria-hidden="true"
        draggable={false}
      />
    </span>
  );
}

export function EngineBadge(props: { engine: EngineId; compact?: boolean }) {
  const meta = () => ENGINE_META[props.engine];
  return (
    <Badge class="items-center gap-1.5 font-mono tracking-tight" tone={meta().tone}>
      <ProviderIcon engine={props.engine} size={props.compact ? 14 : 16} />
      {props.compact ? meta().shortLabel : meta().label}
    </Badge>
  );
}

const statusTones = {
  running: "accent",
  streaming: "accent",
  dispatched: "accent",
  requested: "accent",
  pending: "privileged",
  interrupted: "privileged",
  completed: "success",
  approved: "success",
  failed: "danger",
  denied: "danger",
  cancelled: "neutral",
  expired: "neutral",
} as const;

const threadColors: Partial<Record<ThreadStatus, string>> = {
  running: "var(--accent-fg)",
  queued: "var(--accent-border)",
  awaiting_permission: "var(--privileged-fg)",
  needs_input: "var(--privileged-fg)",
  completed: "var(--success-fg)",
  failed: "var(--danger-fg)",
  blocked: "var(--danger-fg)",
  reminded: "var(--untrusted-fg)",
};

export function ThreadStatusDot(props: { status: ThreadStatus }) {
  return (
    <span
      title={tr(props.status)}
      class="inline-block size-2 shrink-0 rounded-full"
      classList={{
        "animate-pulse": props.status === "running" || props.status === "awaiting_permission",
      }}
      style={{ background: threadColors[props.status] ?? "var(--fg-subtle)" }}
    />
  );
}

function StatusBadge(props: { status: TurnStatus | ToolCallStatus | PermissionStatus }) {
  return (
    <Badge tone={statusTones[props.status]} class="font-mono uppercase">
      {tr(props.status)}
    </Badge>
  );
}

export function TurnStatusPill(props: { status: TurnStatus }) {
  return <StatusBadge status={props.status} />;
}
export function ToolCallStatusBadge(props: { status: ToolCallStatus }) {
  return <StatusBadge status={props.status} />;
}
export function PermissionStatusBadge(props: { status: PermissionStatus }) {
  return <StatusBadge status={props.status} />;
}

export function collectConflictFiles(
  conflictDetails: readonly ThreadConflictInfo[] | undefined,
): readonly string[] {
  if (!conflictDetails || conflictDetails.length === 0) {
    return [];
  }
  const files = new Set<string>();
  for (const detail of conflictDetails) {
    for (const file of detail.conflictingFiles) {
      if (file.trim().length > 0) {
        files.add(file.trim());
      }
    }
  }
  return Array.from(files);
}

export function formatConflictSummary(
  conflictThreadIds: readonly string[],
  conflictDetails?: readonly ThreadConflictInfo[],
  threads?: Readonly<Record<string, Thread>>,
): string | null {
  const files = collectConflictFiles(conflictDetails);
  if (files.length > 0) {
    const shown = files.slice(0, 2).join(", ");
    const rest = files.length > 2 ? ` +${files.length - 2}` : "";
    return `${tr("! Conflicts:")} ${shown}${rest}`;
  }
  const ids =
    conflictThreadIds.length > 0
      ? conflictThreadIds
      : (conflictDetails ?? []).map((entry) => entry.conflictingThreadId);
  if (ids.length === 0) {
    return null;
  }
  const labels = ids.slice(0, 2).map((id) => threads?.[id]?.title ?? id.slice(-6));
  const rest = ids.length > 2 ? ` +${ids.length - 2}` : "";
  return `${tr("! Conflicts:")} ${labels.join(", ")}${rest}`;
}

export function ConflictBadge(props: {
  readonly conflictThreadIds: readonly string[];
  readonly conflictDetails?: readonly ThreadConflictInfo[];
  readonly threads?: Readonly<Record<string, Thread>>;
  readonly compact?: boolean;
}) {
  const summary = () =>
    formatConflictSummary(props.conflictThreadIds, props.conflictDetails, props.threads);

  return (
    <Show when={summary()}>
      {(text) => (
        <Badge
          title={text()}
          tone="danger"
          class="max-w-full font-mono"
          classList={{ "px-2": !props.compact }}
        >
          <span class="truncate">{text()}</span>
        </Badge>
      )}
    </Show>
  );
}
