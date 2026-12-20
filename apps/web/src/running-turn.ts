import type { Turn } from "@anyprojects/contracts";
import { t as tr } from "./i18n/index.js";

export function isLiveTurn(turn?: Turn) {
  return (
    turn?.status === "requested" || turn?.status === "dispatched" || turn?.status === "streaming"
  );
}

export function runningLabel(turn?: Turn, now?: number, tool?: string) {
  if (!turn || !isLiveTurn(turn)) return tr("Working…");
  const name = tool?.trim();
  const label = name ? tr("Running: {p0}", { p0: name }) : tr("Working");
  if (now === undefined) return name ? label : tr("Working…");
  const seconds = Math.max(0, Math.floor((now - turn.startedAt) / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${label} · ${minutes ? `${tr("{count}m", { count: minutes })} ` : ""}${tr("{count}s", { count: seconds % 60 })}`;
}
