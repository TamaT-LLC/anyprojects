import { writeFileSync } from "node:fs";

const [, , output, name] = process.argv;
const raw = process.env[name]?.trim();
if (!raw) throw new Error(`${name} が空です`);
const isPem = name === "APPLE_API_KEY_BASE64" && raw.startsWith("-----BEGIN");
writeFileSync(output, isPem ? raw : Buffer.from(raw, "base64"), { mode: 0o600 });
