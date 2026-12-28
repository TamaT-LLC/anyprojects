import { createPrivateKey, sign } from "node:crypto";

export const appIdentifier = "com.tamat.anyprojects.mobile";

export function parseArgs(values, flags) {
  const args = Object.create(null);
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const [, name, inline] = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]) ?? [];
    if (name && !(name in args)) {
      if (flags.includes(name) && inline === undefined) {
        args[name] = true;
        continue;
      }
      if (values.includes(name)) {
        const value = inline ?? argv[++i];
        if (value && !value.startsWith("--")) {
          args[name] = value;
          continue;
        }
      }
    }
    throw new Error("コマンドの引数を確認してください。");
  }
  return args;
}

export function validateVersion(version, buildNumber) {
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[1-9]\d*$/.test(buildNumber)) {
    throw new Error("バージョンまたはビルド番号が不正です。");
  }
}

export function decodeSecret(value, prefix) {
  const raw = value?.trim() ?? "";
  if (raw.startsWith(prefix)) return raw;
  const encoded = raw.replace(/\s/g, "");
  if (!encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
    throw new Error("認証情報の Base64 形式が不正です。");
  }
  return Buffer.from(encoded, "base64").toString("utf8").trim();
}

export function signJwt(header, claims, pem) {
  try {
    const key = createPrivateKey(pem);
    const apple = header.alg === "ES256";
    if (
      apple
        ? key.asymmetricKeyDetails?.namedCurve !== "prime256v1"
        : key.asymmetricKeyType !== "rsa"
    ) {
      throw new Error();
    }
    const input = [header, claims]
      .map((item) => Buffer.from(JSON.stringify(item)).toString("base64url"))
      .join(".");
    const signature = sign(
      "sha256",
      Buffer.from(input),
      apple ? { key, dsaEncoding: "ieee-p1363" } : key,
    );
    return input + "." + signature.toString("base64url");
  } catch {
    throw new Error("署名用の秘密鍵を確認してください。");
  }
}

// fetch の例外や JSON の構文エラーにはヘッダーや本文の断片が含まれ得る。
export async function request(fetchImpl, url, options, timeout = 30000) {
  try {
    const response = await fetchImpl(url, {
      ...options,
      redirect: "error",
      signal: AbortSignal.timeout(timeout),
    });
    const text = await response.text();
    let body;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        if (response.ok) throw new Error();
      }
    }
    return { ok: response.ok, status: response.status, body };
  } catch {
    throw new Error("ストア API との通信または応答の読み取りに失敗しました。");
  }
}
