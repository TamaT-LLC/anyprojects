import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";

export interface NativeDirectoryPickerOptions {
  readonly defaultPath?: string;
  readonly multiple?: boolean;
}

export interface NativeDirectoryPickerResult {
  readonly supported: boolean;
  readonly cancelled: boolean;
  readonly paths: readonly string[];
  readonly reason?: "busy" | "timeout" | "error";
}

export type NativeDirectoryPicker = (
  options: NativeDirectoryPickerOptions,
) => Promise<NativeDirectoryPickerResult>;

const chooseFolder = [
  '  if defaultDir is not "" then',
  "    set defaultAlias to POSIX file defaultDir",
  "    if allowMultiple then",
  '      set picked to choose folder with prompt "Select repository or reference folder(s)" default location defaultAlias with multiple selections allowed',
  "    else",
  '      set picked to choose folder with prompt "Select a repository or reference folder" default location defaultAlias',
  "    end if",
  "  else",
  "    if allowMultiple then",
  '      set picked to choose folder with prompt "Select repository or reference folder(s)" with multiple selections allowed',
  "    else",
  '      set picked to choose folder with prompt "Select a repository or reference folder"',
  "    end if",
  "  end if",
];

const DARWIN_CHOOSE_FOLDER_SCRIPT = [
  "on run argv",
  '  set allowMultiple to (item 1 of argv) is "1"',
  "  set defaultDir to item 2 of argv",
  "  try",
  '    tell application "SystemUIServer"',
  "      activate",
  ...chooseFolder,
  "    end tell",
  "  on error number errNum",
  "    if errNum is -128 then error number -128",
  ...chooseFolder,
  "  end try",
  "  if class of picked is list then",
  '    set output to ""',
  "    repeat with itemRef in picked",
  "      set p to POSIX path of itemRef",
  '      if output is "" then',
  "        set output to p",
  "      else",
  "        set output to output & linefeed & p",
  "      end if",
  "    end repeat",
  "    return output",
  "  else",
  "    return POSIX path of picked",
  "  end if",
  "end run",
].join("\n");

async function resolveExistingDirectory(candidate: string | undefined): Promise<string> {
  if (!candidate || candidate.trim().length === 0) {
    return "";
  }
  const resolved = resolve(homedir(), candidate);
  const info = await stat(resolved).catch(() => null);
  return info?.isDirectory() ? resolved : "";
}

function isUserCancelledError(stderr: string, message: string): boolean {
  // execFile の message は -128 を含むスクリプト全文を含むことがある。
  const diagnostic = stderr.trim() || message.replace(DARWIN_CHOOSE_FOLDER_SCRIPT, "");
  return /\(-128\)|user cancel/i.test(diagnostic);
}

const NATIVE_PICKER_TIMEOUT_MS = 5 * 60_000;

/**
 * Opens an OS-native folder picker dialog on the local daemon host (macOS via `osascript`).
 * Returns `{ supported: false, cancelled: true, paths: [] }` on unsupported/headless hosts.
 */
export async function pickNativeDirectories(
  options: NativeDirectoryPickerOptions = {},
): Promise<NativeDirectoryPickerResult> {
  if (process.platform !== "darwin") {
    return { supported: false, cancelled: true, paths: [] };
  }
  const defaultDir = await resolveExistingDirectory(options.defaultPath);
  const allowMultiple = options.multiple === true ? "1" : "0";
  return new Promise((resolveResult) => {
    execFile(
      "osascript",
      ["-e", DARWIN_CHOOSE_FOLDER_SCRIPT, allowMultiple, defaultDir],
      { maxBuffer: 1024 * 1024, timeout: NATIVE_PICKER_TIMEOUT_MS },
      (error, stdout, stderr) => {
        if (error) {
          if (isUserCancelledError(stderr ?? "", error.message)) {
            resolveResult({ supported: true, cancelled: true, paths: [] });
            return;
          }
          if (error.killed || error.signal === "SIGTERM") {
            resolveResult({ supported: false, cancelled: true, paths: [], reason: "timeout" });
            return;
          }
          resolveResult({ supported: false, cancelled: true, paths: [], reason: "error" });
          return;
        }
        const paths = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .map((line) => resolve(line));
        resolveResult({
          supported: true,
          cancelled: paths.length === 0,
          paths,
        });
      },
    );
  });
}
