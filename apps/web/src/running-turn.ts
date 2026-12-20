import type { Turn } from "@anyprojects/contracts";

export function isLiveTurn(turn?: Turn) {
  return (
    turn?.status === "requested" || turn?.status === "dispatched" || turn?.status === "streaming"
  );
}

export function runningLabel(turn?: Turn, now?: number, tool?: string) {
  if (!turn || !isLiveTurn(turn)) return "Working…";
  const name = tool?.trim();
  const label = name ? `Running: ${name}` : "Working";
  if (now === undefined) return name ? label : "Working…";
  const seconds = Math.max(0, Math.floor((now - turn.startedAt) / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${label} · ${minutes ? `${minutes}m ` : ""}${seconds % 60}s`;
}
