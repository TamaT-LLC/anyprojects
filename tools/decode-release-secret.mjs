import { writeFileSync } from "node:fs";

const [, , output, name] = process.argv;
const raw = process.env[name] ?? "";
if (name === "APPLE_API_KEY_BASE64" && raw.trimStart().startsWith("-----BEGIN")) {
  writeFileSync(output, raw.trim(), { mode: 0o600 });
} else {
  const encoded = raw.replace(/[\t-\r ]/g, "");
  if (!encoded || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new Error(`${name} に有効な Base64 文字列を指定してください`);
  }
  writeFileSync(output, Buffer.from(encoded, "base64"), { mode: 0o600 });
}
