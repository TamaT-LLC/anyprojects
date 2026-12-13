/** `launchd` label of the `apps/server` daemon (docs/02-backend-and-data-spec.md §1). */
export const MACOS_LAUNCHD_LABEL = "com.tamat.anyprojects.server";

/** Directory name under `~/Library/Application Support` holding `main.db`, `control.sock`, logs. */
export const DEFAULT_APP_DATA_DIR_NAME = "anyprojects";

/** File name of the daemon control socket inside the data directory. */
export const CONTROL_SOCKET_FILE_NAME = "control.sock";

/** Default loopback WebSocket RPC port of the daemon. */
export const DEFAULT_DAEMON_WS_PORT = 43_120;

/** Minimal PATH `launchd` gives agents; used when the login shell cannot be probed. */
export const LAUNCHD_MINIMAL_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
