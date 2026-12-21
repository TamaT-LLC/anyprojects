import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

export const postinst = `#!/bin/sh
set -eu
if [ "$1" = configure ]; then
  major=$(apparmor_parser --version 2>/dev/null | sed -n '1s/^[^0-9]*\\([0-9][0-9]*\\).*/\\1/p')
  if [ -e /proc/sys/kernel/apparmor_restrict_unprivileged_userns ] && [ "\${major:-0}" -ge 4 ]; then
    install -D -m 0644 /opt/AnyProjects/apparmor/anyprojects /etc/apparmor.d/anyprojects
    apparmor_parser -r /etc/apparmor.d/anyprojects || true
  elif [ "$(cat /proc/sys/kernel/unprivileged_userns_clone 2>/dev/null || echo 1)" = 0 ] ||
       [ "$(cat /proc/sys/user/max_user_namespaces 2>/dev/null || echo 0)" = 0 ] ||
       [ "$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" = 1 ]; then
    chmod 4755 /opt/AnyProjects/chrome-sandbox || true
  fi
fi
`;
export const postrm = `#!/bin/sh
set -eu
case "$1" in
  remove|purge)
    if [ -f /etc/apparmor.d/anyprojects ]; then
      apparmor_parser -R /etc/apparmor.d/anyprojects 2>/dev/null || true
      rm -f /etc/apparmor.d/anyprojects
    fi ;;
esac
`;
export function packageDeb(run, tmp, root, arch, version) {
  const deb = path.join(tmp, "deb");
  const target = arch === "x64" ? "amd64" : "arm64";
  const file = (name) => path.join(deb, name);
  for (const dir of [
    "DEBIAN",
    "opt",
    "usr/bin",
    "usr/share/applications",
    "usr/share/icons/hicolor/512x512/apps",
  ])
    mkdirSync(file(dir), { recursive: true });
  renameSync(root, file("opt/AnyProjects"));
  chmodSync(file("opt/AnyProjects"), 0o755);
  symlinkSync("AnyProjects", file("opt/AnyProjects/anyprojects"));
  symlinkSync("/opt/AnyProjects/anyprojects", file("usr/bin/anyprojects"));
  copyFileSync(
    file("opt/AnyProjects/anyprojects.png"),
    file("usr/share/icons/hicolor/512x512/apps/anyprojects.png"),
  );
  writeFileSync(
    file("usr/share/applications/anyprojects.desktop"),
    `[Desktop Entry]
Type=Application
Name=AnyProjects
Exec=/usr/bin/anyprojects
Icon=anyprojects
Categories=Development;
Terminal=false
`,
  );
  mkdirSync(file("opt/AnyProjects/apparmor"));
  writeFileSync(
    file("opt/AnyProjects/apparmor/anyprojects"),
    `abi <abi/4.0>,
include <tunables/global>
profile anyprojects /opt/AnyProjects/AnyProjects flags=(unconfined) {
  userns,
  include if exists <local/anyprojects>
}
`,
  );
  writeFileSync(
    file("DEBIAN/control"),
    `Package: anyprojects
Version: ${version.replace("-", "~")}
Architecture: ${target}
Maintainer: TamaT-LLC <TamaT-LLC@users.noreply.github.com>
Depends: libgtk-3-0 | libgtk-3-0t64, libnss3, libasound2 | libasound2t64, libgbm1, libxss1, libxtst6
Description: AnyProjects desktop
`,
  );
  for (const [script, contents] of Object.entries({ postinst, postrm }))
    writeFileSync(file("DEBIAN/" + script), contents, { mode: 0o755 });
  run(
    "dpkg-deb",
    "--root-owner-group",
    "-Zgzip",
    "--build",
    deb,
    path.resolve("release", `AnyProjects-${version}-linux-${target}.deb`),
  );
}
