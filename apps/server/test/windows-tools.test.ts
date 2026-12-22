import { expect, it, vi } from "vitest";
import { gitExecutable } from "../src/git/git-command.js";
import { childEnv } from "../src/runtime/windows-tools.js";

const probes = vi.hoisted(() =>
  vi.fn((file: string) => ({
    isFile: () =>
      [
        "C:\\Git Tools\\git.exe",
        "D:\\tools\\git.com",
        "git.exe",
        "git.com",
        "C:\\repo\\git.exe",
        "C:\\repo\\git.com",
      ].includes(file),
  })),
);
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  statSync: probes,
}));

it("Windows では cwd の git.exe や git.com を探さず、PATH の変更時だけ再解決する", () => {
  const env = {
    Path: ';.;.\\bin;C:bin;\\repo;\\\\host\\share;"C:\\Git Tools";',
    NODEFAULTCURRENTDIRECTORYINEXEPATH: "0",
  };
  vi.stubGlobal(
    "process",
    Object.create(process, {
      platform: { value: "win32" },
      cwd: { value: () => "C:\\repo" },
      env: { value: env },
    }),
  );
  try {
    expect(gitExecutable()).toBe("C:\\Git Tools\\git.exe");
    expect(gitExecutable()).toBe("C:\\Git Tools\\git.exe");
    expect(probes.mock.calls).toEqual([["C:\\Git Tools\\git.exe"]]);
    expect(childEnv(env)).toEqual({
      PATH: "C:\\Git Tools",
      NoDefaultCurrentDirectoryInExePath: "1",
    });
    env.Path = "D:\\tools";
    expect(gitExecutable()).toBe("D:\\tools\\git.com");
    env.Path = ".;relative;;C:tools";
    expect(gitExecutable).toThrow("PATH");
    expect(probes.mock.calls.slice(1)).toEqual([["D:\\tools\\git.exe"], ["D:\\tools\\git.com"]]);
  } finally {
    vi.unstubAllGlobals();
  }
});
