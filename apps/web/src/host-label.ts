import type { DesktopHostSummary } from "@anyprojects/contracts";
import { createContext } from "solid-js";
import { formatDesktopHostDisplayName, formatDesktopHostTransportLabel } from "./desktop-bridge.js";
import { t as tr } from "./i18n/index.js";

export interface HostLabel {
  readonly id: string;
  readonly name: string;
}
export const HostLabelContext = createContext<() => HostLabel | undefined>(() => undefined);

export function resolveHostLabels(hosts: readonly DesktopHostSummary[]) {
  const labels = new Map<string, string>();
  for (const host of hosts) {
    const name = formatDesktopHostDisplayName(host);
    const collision = hosts.some(
      (other) => other.id !== host.id && formatDesktopHostDisplayName(other) === name,
    );
    const detail = formatDesktopHostTransportLabel(host.transport);
    const sameTransport =
      collision &&
      hosts.some(
        (other) =>
          other.id !== host.id &&
          formatDesktopHostDisplayName(other) === name &&
          formatDesktopHostTransportLabel(other.transport) === detail,
      );
    labels.set(
      host.id,
      collision
        ? tr("{p0} ({p1})", { p0: name, p1: sameTransport ? `${detail} · ${host.id}` : detail })
        : name,
    );
  }
  return labels;
}
