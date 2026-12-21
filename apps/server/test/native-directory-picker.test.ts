import { execFile, execFileSync } from "node:child_process";
import { expect, it, vi } from "vitest";
import { pickNativeDirectories } from "../src/ws/native-directory-picker.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn(),
}));

it.runIf(process.platform === "darwin")(
  "macOS の選択スクリプトをコンパイルし、キャンセルと起動失敗を区別する",
  async () => {
    const run = vi.mocked(execFile);
    for (const message of ["execution error: (-128)", "not authorized", ""]) {
      const pending = pickNativeDirectories({ multiple: true });
      await Promise.resolve();
      const [command, args, , callback] = run.mock.calls.at(-1) ?? [];
      expect(command).toBe("osascript");
      if (!Array.isArray(args) || typeof callback !== "function")
        throw new Error("引数がありません");
      const script = String(args[1]);
      expect(script).toContain('tell application "SystemUIServer"');
      expect(script).toContain("if errNum is -128 then error number -128");
      expect(args.slice(2)).toEqual(["1", ""]);
      // ダイアログを開かずに両方の分岐を AppleScript として検査する。
      execFileSync("osascript", ["-e", script.replace("on run argv", "on run argv\nreturn 1")]);
      callback(
        message ? new Error(`Command failed: osascript -e ${script}\n${message}`) : null,
        "/tmp/a/\n/tmp/b/\n",
        message,
      );
      expect(await pending).toEqual(
        message
          ? {
              supported: message.includes("-128"),
              cancelled: true,
              paths: [],
              ...(message.includes("-128") ? {} : { reason: "error" }),
            }
          : { supported: true, cancelled: false, paths: ["/tmp/a", "/tmp/b"] },
      );
    }
  },
);
