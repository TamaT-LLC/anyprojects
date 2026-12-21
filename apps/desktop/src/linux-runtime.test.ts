import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { currentRuntime, stageRuntime } from "./linux-runtime.js";

it("AppImage 世代は競合しても巻き戻らず、相対リンクと直前の世代を保持する", async () => {
  const data = await fs.mkdtemp(path.join(tmpdir(), "runtime "));
  const shim = path.resolve(import.meta.dirname, "../../mcp-bridge/native-bin/process-shim");
  try {
    const stage = async (version: string, buildId: string, protectedIds?: readonly string[]) => {
      const source = await fs.mkdtemp(path.join(data, "mount-"));
      const app = path.join(source, "resources/app");
      await fs.mkdir(path.join(app, "server"), { recursive: true });
      await fs.writeFile(path.join(app, "server/cli.js"), "server");
      await fs.writeFile(path.join(app, "package.json"), JSON.stringify({ version, buildId }));
      await fs.writeFile(path.join(source, "AnyProjects"), "bin", { mode: 0o755 });
      await fs.symlink("AnyProjects", path.join(source, "link"));
      return stageRuntime(data, source, shim, protectedIds);
    };
    await stage("1.0.0", "one");
    await Promise.all([stage("1.1.0", "two"), stage("0.1.0", "old")]);
    expect((await stage("1.1.0", "other")).changed).toBe(false);
    const broken = path.join(data, "runtime/three/resources/app");
    await fs.mkdir(broken, { recursive: true });
    await fs.writeFile(path.join(broken, "package.json"), "{");
    await stage("1.2.0", "three", ["one"]);
    expect(await fs.readlink(currentRuntime(data))).toBe("three");
    expect(await fs.readlink(path.join(currentRuntime(data), "link"))).toBe("AnyProjects");
    expect((await fs.readdir(path.join(data, "runtime"))).sort()).toEqual([
      ".lock",
      "current",
      "one",
      "three",
      "two",
    ]);
    await fs.writeFile(path.join(broken, "package.json"), "{");
    await expect(stage("1.2.0", "three", ["three"])).rejects.toThrow("protected");
    await stage("1.2.0", "three");
    expect(JSON.parse(await fs.readFile(path.join(broken, "package.json"), "utf8")).buildId).toBe(
      "three",
    );
    expect((await fs.stat(path.join(data, "runtime/two"))).isDirectory()).toBe(true);
    await expect(stage("2.0.0", "../escape")).rejects.toThrow("build ID");
    expect(await fs.readlink(currentRuntime(data))).toBe("three");
    await stage("1.3.0", "four");
    expect((await fs.readdir(path.join(data, "runtime"))).sort()).toEqual([
      ".lock",
      "current",
      "four",
      "three",
    ]);
  } finally {
    await fs.rm(data, { recursive: true, force: true });
  }
});
