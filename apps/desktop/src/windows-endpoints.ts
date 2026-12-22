import { lstatSync, readFileSync } from "node:fs";
import { daemonEndpointsPath, parseDaemonEndpoints } from "@anyprojects/contracts";

export function windowsControlPath(dataDir: string) {
  try {
    const manifest = daemonEndpointsPath({ dataDir });
    const info = lstatSync(manifest);
    if (!info.isFile() || info.size > 4096) return null;
    const target = parseDaemonEndpoints(readFileSync(manifest, "utf8"))?.controlSocketPath;
    return target?.startsWith("\\\\.\\pipe\\") ? target : null;
  } catch {
    return null;
  }
}
