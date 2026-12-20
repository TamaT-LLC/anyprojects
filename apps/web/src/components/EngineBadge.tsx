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

export interface EngineMeta {
  readonly id: EngineId;
  readonly label: string;
  readonly shortLabel: string;
  readonly badgeClass: string;
  readonly icon: string;
}

export const ENGINE_META: Record<EngineId, EngineMeta> = {
  claude: {
    id: "claude",
    label: "Claude Code",
    shortLabel: "claude",
    badgeClass: "bg-amber-500/15 text-amber-300 border border-amber-500/30",
    icon: claudeIcon,
  },
  codex: {
    id: "codex",
    label: "OpenAI Codex",
    shortLabel: "codex",
    badgeClass: "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30",
    icon: openaiIcon,
  },
  antigravity: {
    id: "antigravity",
    label: "Antigravity",
    shortLabel: "agy",
    badgeClass: "bg-sky-500/15 text-sky-300 border border-sky-500/30",
    icon: antigravityIcon,
  },
  grok: {
    id: "grok",
    label: "Grok Build",
    shortLabel: "grok",
    badgeClass: "bg-violet-500/15 text-violet-300 border border-violet-500/30",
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
    <span
      class={`inline-flex items-center gap-1.5 rounded-md font-mono font-medium tracking-tight ${
        props.compact ? "px-1.5 py-0.5 text-[10px]" : "px-2 py-0.5 text-[11px]"
      } ${meta().badgeClass}`}
    >
      <ProviderIcon engine={props.engine} size={props.compact ? 14 : 16} />
      {props.compact ? meta().shortLabel : meta().label}
    </span>
  );
}

export function ThreadStatusDot(props: { status: ThreadStatus }) {
  const dotClass = () => {
    switch (props.status) {
      case "running":
        return "bg-sky-400 animate-pulse";
      case "awaiting_permission":
        return "bg-amber-400 animate-pulse";
      case "queued":
        return "bg-indigo-400";
      case "completed":
        return "bg-emerald-400";
      case "failed":
      case "blocked":
        return "bg-rose-400";
      case "needs_input":
        return "bg-amber-300";
      case "reminded":
        return "bg-violet-400";
      default:
        return "bg-zinc-600";
    }
  };

  return (
    <span
      title={tr(props.status)}
      class={`inline-block h-2 w-2 shrink-0 rounded-full ${dotClass()}`}
    />
  );
}

export function TurnStatusPill(props: { status: TurnStatus }) {
  const style = () => {
    switch (props.status) {
      case "streaming":
        return "bg-sky-500/15 text-sky-300 border-sky-500/30";
      case "dispatched":
      case "requested":
        return "bg-indigo-500/15 text-indigo-300 border-indigo-500/30";
      case "completed":
        return "bg-emerald-500/15 text-emerald-300 border-emerald-500/30";
      case "interrupted":
        return "bg-amber-500/15 text-amber-300 border-amber-500/30";
      case "failed":
        return "bg-rose-500/15 text-rose-300 border-rose-500/30";
    }
  };
  return (
    <span
      class={`inline-flex items-center rounded-full border px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider ${style()}`}
    >
      {tr(props.status)}
    </span>
  );
}

export function ToolCallStatusBadge(props: { status: ToolCallStatus }) {
  const style = () => {
    switch (props.status) {
      case "running":
        return "text-sky-300 bg-sky-500/10 border-sky-500/30";
      case "completed":
        return "text-emerald-300 bg-emerald-500/10 border-emerald-500/30";
      case "failed":
        return "text-rose-300 bg-rose-500/10 border-rose-500/30";
      case "cancelled":
        return "text-zinc-400 bg-zinc-800 border-zinc-700";
    }
  };
  return (
    <span
      class={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase ${style()}`}
    >
      {tr(props.status)}
    </span>
  );
}

export function PermissionStatusBadge(props: { status: PermissionStatus }) {
  const style = () => {
    switch (props.status) {
      case "pending":
        return "text-amber-300 bg-amber-500/15 border-amber-500/30";
      case "approved":
        return "text-emerald-300 bg-emerald-500/15 border-emerald-500/30";
      case "denied":
        return "text-rose-300 bg-rose-500/15 border-rose-500/30";
      case "cancelled":
      case "expired":
        return "text-zinc-400 bg-zinc-800 border-zinc-700";
    }
  };
  return (
    <span
      class={`inline-flex items-center rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase ${style()}`}
    >
      {tr(props.status)}
    </span>
  );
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
        <span
          title={text()}
          class={`inline-flex max-w-full items-center truncate rounded border border-rose-500/40 bg-rose-500/15 font-mono font-medium text-rose-300 ${
            props.compact ? "px-1.5 py-0.5 text-[10px]" : "px-2 py-0.5 text-[11px]"
          }`}
        >
          <span class="truncate">{text()}</span>
        </span>
      )}
    </Show>
  );
}
