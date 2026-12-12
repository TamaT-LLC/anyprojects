import type {
  EngineId,
  PermissionStatus,
  ThreadStatus,
  ToolCallStatus,
  TurnStatus,
} from "@anyprojects/contracts";

export interface EngineMeta {
  readonly id: EngineId;
  readonly label: string;
  readonly shortLabel: string;
  readonly badgeClass: string;
  readonly dotClass: string;
}

export const ENGINE_META: Record<EngineId, EngineMeta> = {
  claude: {
    id: "claude",
    label: "Claude Code",
    shortLabel: "claude",
    badgeClass:
      "bg-amber-500/15 text-amber-300 border border-amber-500/30",
    dotClass: "bg-amber-400",
  },
  codex: {
    id: "codex",
    label: "OpenAI Codex",
    shortLabel: "codex",
    badgeClass:
      "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30",
    dotClass: "bg-emerald-400",
  },
  antigravity: {
    id: "antigravity",
    label: "Antigravity",
    shortLabel: "agy",
    badgeClass: "bg-sky-500/15 text-sky-300 border border-sky-500/30",
    dotClass: "bg-sky-400",
  },
  grok: {
    id: "grok",
    label: "Grok Build",
    shortLabel: "grok",
    badgeClass:
      "bg-violet-500/15 text-violet-300 border border-violet-500/30",
    dotClass: "bg-violet-400",
  },
};

export function EngineBadge(props: { engine: EngineId; compact?: boolean }) {
  const meta = () => ENGINE_META[props.engine];
  return (
    <span
      class={`inline-flex items-center gap-1.5 rounded-md font-mono font-medium tracking-tight ${
        props.compact ? "px-1.5 py-0.5 text-[10px]" : "px-2 py-0.5 text-[11px]"
      } ${meta().badgeClass}`}
    >
      <span class={`h-1.5 w-1.5 rounded-full ${meta().dotClass}`} />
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
      title={props.status}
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
      {props.status}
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
      {props.status}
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
      {props.status}
    </span>
  );
}
