export function responsiveArgs(raw, width, height, lang) {
  const args = [];
  for (let i = 0; i < raw.length; i++) {
    const arg = raw[i];
    if (arg === "--launch-option") {
      args.push(arg, raw[++i]);
      continue;
    }
    const match = /^--(width|height|time-limit|output-path)(?:=(.*))?$/.exec(arg);
    if (!match) {
      args.push(arg);
      continue;
    }
    const value = match[2] ?? raw[++i];
    if (match[1] === "output-path") args.push("--output-path", `${value}-${width}-${lang}`);
  }
  return [...args, "--width", String(width), "--height", String(height), "--time-limit", "6s"];
}
