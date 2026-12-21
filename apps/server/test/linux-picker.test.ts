import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { pickNativeDirectories } from "../src/ws/native-directory-picker.js";

it("Linux の GUI、キャンセル、ツール不在を区別する", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "linux-picker-"));
  const platform = vi.spyOn(process, "platform", "get");
  try {
    platform.mockReturnValue("linux");
    vi.stubEnv("PATH", dir);
    vi.stubEnv("DISPLAY", "");
    vi.stubEnv("WAYLAND_DISPLAY", "");
    const unavailable = { supported: false, cancelled: true, paths: [] };
    expect(await pickNativeDirectories()).toEqual(unavailable);
    vi.stubEnv("WAYLAND_DISPLAY", "wayland-0");
    expect(await pickNativeDirectories()).toEqual(unavailable);
    await writeFile(path.join(dir, "kdialog"), "#!/bin/sh\necho /tmp/k\n", { mode: 0o755 });
    expect((await pickNativeDirectories()).paths).toEqual(["/tmp/k"]);
    const zenity = path.join(dir, "zenity");
    await writeFile(
      zenity,
      '#!/bin/sh\n[ "$3" = --multiple ] || exit 1\nprintf "/tmp/a b\\n/tmp/c\\n"\n',
      { mode: 0o755 },
    );
    expect(await pickNativeDirectories()).toEqual({ supported: true, cancelled: true, paths: [] });
    expect((await pickNativeDirectories({ multiple: true })).paths).toEqual(["/tmp/a b", "/tmp/c"]);
  } finally {
    platform.mockRestore();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});
