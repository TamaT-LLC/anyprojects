import { createPrivateKey, sign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

export function signChecksums(bytes, pem, keyId) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(keyId)) throw new Error("Invalid signing key ID");
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Ed25519 required");
  return JSON.stringify({ keyId, signature: sign(null, bytes, key).toString("base64") }) + "\n";
}

if (import.meta.main) {
  const pem = process.env.RELEASE_SIGNING_PRIVATE_KEY;
  const id = process.env.RELEASE_SIGNING_KEY_ID;
  if (pem || id) {
    if (!pem || !id) throw new Error("Incomplete release signing configuration");
    const file = "SHA256SUMS.txt";
    writeFileSync(file + ".sig", signChecksums(readFileSync(file), pem, id), { flag: "wx" });
  } else console.log("署名鍵が未設定のため Linux の自動更新は無効です。");
}
