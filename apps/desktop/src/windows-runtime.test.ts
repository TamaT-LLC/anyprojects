import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { collectWindowsRuntimes, stageWindowsRuntime, windowsCurrent } from "./windows-runtime.js";

vi.mock("node:fs/promises", async (importOriginal) => ({ ...(await importOriginal<typeof fs>()) }));

async function fixture(data: string) {
  const source = path.join(data, "source");
  for (const file of [
    "AnyProjects.exe",
    "resources/app/server/cli.js",
    "resources/app/desktop/main.js",
    "resources/app/native-bin/anyprojects-daemon-host.exe",
  ]) {
    const dest = path.join(source, file);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, file.endsWith(".exe") ? "MZcode" : "code");
  }
  const stage = async (n: number) => {
    await fs.writeFile(
      path.join(source, "resources/app/package.json"),
      JSON.stringify({ version: `${n}.0.0`, buildId: `id${n}` }),
    );
    return stageWindowsRuntime(data, source);
  };
  return stage;
}
it("世代の巻き戻しを防ぎ、使用中の世代を保護してロック解除後に掃除する", async () => {
  const data = await fs.mkdtemp(path.join(tmpdir(), "runtime-"));
  try {
    const stage = await fixture(data);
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
      JSON.stringify({ ...active, runtimeDir: path.join(data, "source") }),
    );
    await expect(windowsCurrent(data)).rejects.toThrow("pointer");
  } finally {
    await fs.rm(data, { recursive: true, force: true });
  }
});

it.each(["missing", "broken", "mismatch", "directory"])(
  "破損した同一世代を配布物から再構築する %s",
  async (mode) => {
    const data = await fs.mkdtemp(path.join(tmpdir(), "runtime-repair-"));
    try {
      const stage = await fixture(data);
      const dir = path.join(data, "runtime/id2");
      await stage(1);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "incomplete"), "partial");
      const current = await stage(2);
      await expect(fs.stat(path.join(dir, "incomplete"))).rejects.toMatchObject({ code: "ENOENT" });
      const manifest = path.join(dir, "resources/app/package.json");
      if (mode === "missing" || mode === "directory") {
        await fs.unlink(manifest);
        if (mode === "directory") await fs.mkdir(manifest);
      } else
        await fs.writeFile(
          manifest,
          mode === "broken" ? "{" : JSON.stringify({ buildId: "wrong", version: "2.0.0" }),
        );
      await expect(windowsCurrent(data)).rejects.toThrow();
      expect(await stage(2)).toEqual(current);
      expect(await windowsCurrent(data)).toMatchObject({ buildId: "id2", previousBuildId: "id1" });
    } finally {
      await fs.rm(data, { recursive: true, force: true });
    }
  },
);

it.each(["manifest", "missing-exe", "corrupt-exe", "pointer", "missing-pointer", "missing-dir"])(
  "現行世代の破損時は古い版の正常な別世代からも復旧できる %s",
  async (mode) => {
    const data = await fs.mkdtemp(path.join(tmpdir(), "runtime-recover-"));
    try {
      const stage = await fixture(data);
      const current = await stage(2);
      const pointer = path.join(data, "runtime/current.json");
      const exe = path.join(current.runtimeDir, "AnyProjects.exe");
      switch (mode) {
        case "manifest":
          await fs.writeFile(path.join(current.runtimeDir, "resources/app/package.json"), "{");
          break;
        case "missing-exe":
          await fs.unlink(exe);
          break;
        case "corrupt-exe":
          await fs.writeFile(exe, "bad");
          break;
        case "pointer":
          await fs.writeFile(pointer, "{");
          break;
        case "missing-pointer":
          await fs.unlink(pointer);
          break;
        case "missing-dir":
          await fs.rm(current.runtimeDir, { recursive: true });
          break;
      }
      const recovered = await stage(1);
      expect(recovered.buildId).toBe("id1");
      expect(recovered.previousBuildId).toBeUndefined();
      expect(await windowsCurrent(data)).toEqual(recovered);
      expect(JSON.parse(await fs.readFile(pointer, "utf8"))).toEqual(recovered);
    } finally {
      await fs.rm(data, { recursive: true, force: true });
    }
  },
);

it.each(["EACCES", "EBUSY", "EPERM", "EIO", "EMFILE", undefined])(
  "現行世代の読み取りで %s が発生したら旧版を配置せず元のエラーを返す",
  async (code) => {
    const data = await fs.mkdtemp(path.join(tmpdir(), "runtime-io-"));
    try {
      const stage = await fixture(data);
      const current = await stage(2);
      const base = path.join(data, "runtime");
      const pointer = path.join(base, "current.json");
      const original = await fs.readFile(pointer, "utf8");
      const readFile = fs.readFile;
      for (const blocked of [
        pointer,
        path.join(current.runtimeDir, "resources/app/package.json"),
      ]) {
        const failure = Object.assign(new Error(code ?? "unknown read failure"), { code });
        const spy = vi.spyOn(fs, "readFile").mockImplementation(async (file, options) => {
          if (file === blocked) throw failure;
          return readFile(file, options);
        });
        const rename = vi.spyOn(fs, "rename");
        const remove = vi.spyOn(fs, "rm");
        try {
          await expect(stage(1)).rejects.toBe(failure);
          expect(rename).not.toHaveBeenCalled();
          expect(remove).not.toHaveBeenCalled();
        } finally {
          rename.mockRestore();
          remove.mockRestore();
          spy.mockRestore();
        }
        expect(await fs.readFile(pointer, "utf8")).toBe(original);
        expect(await windowsCurrent(data)).toEqual(current);
        expect((await fs.readdir(base)).sort()).toEqual(["current.json", "id2"]);
      }
    } finally {
      await fs.rm(data, { recursive: true, force: true });
    }
  },
);
