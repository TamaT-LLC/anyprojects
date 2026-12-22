import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { collectWindowsRuntimes, stageWindowsRuntime, windowsCurrent } from "./windows-runtime.js";

it("世代の巻き戻しを防ぎ、使用中の世代を保護してロック解除後に掃除する", async () => {
  const data = await fs.mkdtemp(path.join(tmpdir(), "runtime-"));
  try {
    const source = path.join(data, "source");
    for (const file of [
      "AnyProjects.exe",
      "resources/app/server/cli.js",
      "resources/app/desktop/main.js",
      "resources/app/native-bin/anyprojects-daemon-host.exe",
    ]) {
      const dest = path.join(source, file);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, "code");
    }
    const stage = async (n: number) => {
      await fs.writeFile(
        path.join(source, "resources/app/package.json"),
        JSON.stringify({ version: `${n}.0.0`, buildId: `id${n}` }),
      );
      return stageWindowsRuntime(data, source);
    };
    for (let n = 1; n <= 5; n++) await stage(n);
    const active = await stage(2);
    expect(active).toMatchObject({
      version: 1,
      buildId: "id5",
      previousBuildId: "id4",
      appVersion: "5.0.0",
    });
    expect(await windowsCurrent(data)).toEqual(active);
    const remove = vi.fn(async (file: Parameters<typeof fs.rm>[0]) => {
      throw Object.assign(new Error("busy"), {
        code: String(file).endsWith("1") ? "EPERM" : "EBUSY",
      });
    });
    await collectWindowsRuntimes(data, active, "id3", remove);
    expect(remove).toHaveBeenCalledTimes(2);
    await collectWindowsRuntimes(data, active, "id3");
    expect((await fs.readdir(path.join(data, "runtime"))).sort()).toEqual([
      "current.json",
      "id3",
      "id4",
      "id5",
    ]);
    await fs.writeFile(
      path.join(data, "runtime/current.json"),
      JSON.stringify({ ...active, runtimeDir: source }),
    );
    await expect(windowsCurrent(data)).rejects.toThrow("pointer");
  } finally {
    await fs.rm(data, { recursive: true, force: true });
  }
});
