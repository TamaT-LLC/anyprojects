import { execFile } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { VerificationNetworkMode } from "@anyprojects/contracts";

export const BWRAP_PATH = "/usr/bin/bwrap";
const base = [
  "--die-with-parent",
  "--ro-bind",
  "/",
  "/",
  "--dev",
  "/dev",
  "--proc",
  "/proc",
  "--tmpfs",
  "/tmp",
];
const isolated = [...base, "--new-session", "--unshare-pid", "--unshare-ipc"];
const execute = promisify(execFile);

export function createBwrapProbe(
  run: (file: string, args: string[]) => Promise<unknown> = (file, args) =>
    execute(file, args, { timeout: 5000, killSignal: "SIGKILL", maxBuffer: 65536 }),
) {
  let cached: Promise<boolean> | undefined;
  async function probe() {
    try {
      const binary = existsSync("/usr/bin/true") ? "/usr/bin/true" : "/bin/true";
      await run(BWRAP_PATH, [...base, "--unshare-net", "--", binary]);
      // Docker では userns が使えても PID 分離後の proc マウントだけ拒否される場合がある。
      await run(BWRAP_PATH, [...isolated, "--unshare-net", "--", binary]);
      return true;
    } catch {
      return false;
    }
  }
  return () => (cached ??= probe());
}

export const probeLinuxBwrap = createBwrapProbe();

interface LinuxBwrapOptions {
  realDataDir: string;
  realSandboxDir: string;
  cwd: string;
  networkMode: VerificationNetworkMode;
  blockedSocketPaths?: readonly string[];
  realHomeDir?: string;
  runtimeDir?: string;
}

export const DOCKER_SOCKET_HOME_REL_PATHS = [
  ".docker/run/docker.sock",
  ".colima/default/docker.sock",
  ".orbstack/run/docker.sock",
  ".rd/docker.sock",
] as const;

export const SENSITIVE_HOME_REL_PATHS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".config/gh",
  ".config/gcloud",
  ".config/op",
  ".kube",
  ".docker",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
] as const;

function contains(root: string, path: string): boolean {
  return root === "/" || root === path || path.startsWith(`${root}/`);
}

export function buildLinuxBwrapArgs(options: LinuxBwrapOptions): string[] {
  const home = options.realHomeDir ?? homedir();
  const runtime = options.runtimeDir ?? process.env.XDG_RUNTIME_DIR;
  const sandbox = realpathSync(options.realSandboxDir);
  const cwd = realpathSync(options.cwd);
  if (!contains(sandbox, cwd) || sandbox === "/") throw new Error("Unsafe bwrap workspace");
  // ホストの /proc/<pid>/root 経由でマスクを迂回できないよう PID も隔離する。
  const args = [...isolated];
  switch (options.networkMode) {
    case "none":
    case "loopback":
      args.push("--unshare-net");
      break;
    case "full":
      break; // 人間による毎回の承認が必要。
    default:
      throw new Error("Unknown network mode");
  }
  // full でも共有するのはネットワーク名前空間だけ。dataDir の local-ws.token と
  // secrets/control.key は隠す。control.sock と mcp.sock は dataDir、XDG_RUNTIME_DIR、
  // 長いパス用の /tmp のいずれでも隠し、個別指定やリンク先もマスクする。
  const masks = new Map<string, boolean>();
  for (const path of [
    options.realDataDir,
    ...(runtime && isAbsolute(runtime) ? [runtime] : []),
    ...DOCKER_SOCKET_HOME_REL_PATHS.map((name) => join(home, name)),
    ...SENSITIVE_HOME_REL_PATHS.map((name) => join(home, name)),
    "/var/run/docker.sock",
    "/run/docker.sock",
    ...(options.blockedSocketPaths ?? []),
  ]) {
    try {
      const target = realpathSync(path);
      const stat = lstatSync(target);
      if (
        stat.isSymbolicLink() ||
        target === "/" ||
        contains(sandbox, target) ||
        contains(target, sandbox)
      ) {
        throw new Error("Unsafe bwrap mask");
      }
      masks.set(target, stat.isDirectory());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  const hidden = ["/tmp", "/dev", "/proc"];
  for (const [path, directory] of [...masks].sort(([a], [b]) => a.length - b.length)) {
    if (hidden.some((parent) => contains(parent, path))) continue;
    if (directory) {
      args.push("--tmpfs", path);
      hidden.push(path);
    } else args.push("--ro-bind", "/dev/null", path);
  }
  args.push("--bind", sandbox, sandbox, "--chdir", cwd, "--");
  return args;
}
