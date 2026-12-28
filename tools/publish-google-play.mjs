import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  appIdentifier,
  decodeSecret,
  parseArgs,
  request,
  signJwt,
  validateVersion,
} from "./store-api.mjs";
import { readReleaseNotes } from "./store-release-notes.mjs";

const oauth = "https://oauth2.googleapis.com/token";
const publisher = "https://androidpublisher.googleapis.com";

function readAccount(env, file) {
  try {
    const json = file
      ? readFileSync(file, "utf8")
      : decodeSecret(env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64, "{");
    return JSON.parse(json);
  } catch {
    throw new Error("Google Play サービスアカウントの JSON を確認してください。");
  }
}

export function googleJwt(account, iat = Math.floor(Date.now() / 1000)) {
  if (
    typeof account?.client_email !== "string" ||
    !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(account.client_email) ||
    typeof account.private_key !== "string" ||
    !account.private_key.startsWith("-----BEGIN PRIVATE KEY-----")
  ) {
    throw new Error("サービスアカウントの client_email または private_key が不正です。");
  }
  return signJwt(
    { alg: "RS256", typ: "JWT" },
    {
      iss: account.client_email,
      scope: "https://www.googleapis.com/auth/androidpublisher",
      aud: oauth,
      iat,
      exp: iat + 3600,
    },
    account.private_key,
  );
}

function readBundle(aab) {
  if (!aab?.endsWith(".aab") || /-unsigned\.aab$/i.test(aab)) {
    throw new Error("署名済みの .aab を指定してください。");
  }
  let bytes;
  try {
    bytes = readFileSync(aab);
  } catch {
    throw new Error("AAB を読み込めません。");
  }
  if (!bytes.subarray(0, 4).equals(Buffer.from("PK\x03\x04")))
    throw new Error("AAB の ZIP ヘッダーが不正です。");
  return bytes;
}

export async function publishGooglePlay({
  version,
  versionCode,
  aab,
  packageName = appIdentifier,
  track = "production",
  status = "completed",
  fallbackDraft = false,
  serviceAccountFile,
  env = process.env,
  fetchImpl = fetch,
  log = console.log,
}) {
  validateVersion(version, versionCode);
  if (
    !["production", "internal", "beta", "alpha"].includes(track) ||
    !["completed", "draft"].includes(status)
  ) {
    throw new Error("Google Play のトラックまたは公開状態が不正です。");
  }
  const notes = readReleaseNotes(version);
  const bundle = readBundle(aab);
  const assertion = googleJwt(readAccount(env, serviceAccountFile));
  const auth = await request(fetchImpl, oauth, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  const token = auth.body?.access_token;
  if (!auth.ok || typeof token !== "string" || !token.trim()) {
    throw new Error(`Google OAuth 認証に失敗しました（HTTP ${auth.status}）。`);
  }
  async function call(operation, path, method, data, allowDraft = false) {
    const upload = Buffer.isBuffer(data);
    const result = await request(
      fetchImpl,
      publisher + path,
      {
        method,
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": upload ? "application/octet-stream" : "application/json",
        },
        body: upload ? data : JSON.stringify(data),
      },
      upload ? 120000 : 30000,
    );
    if (result.ok) return result.body;
    if (allowDraft && result.status === 400 && /\bdraft\b/i.test(result.body?.error?.message))
      return false;
    throw new Error(`Google Play で${operation}に失敗しました（HTTP ${result.status}）。`);
  }

  const edits = `/androidpublisher/v3/applications/${encodeURIComponent(packageName)}/edits`;
  const edit = await call("編集の開始", edits, "POST", {});
  if (!edit?.id) throw new Error("Google Play の編集 ID がありません。");
  const path = edits + "/" + encodeURIComponent(edit.id);
  const { bundles = [] } = await call("AAB 一覧の取得", path + "/bundles", "GET");
  const existing = bundles.find((entry) => String(entry.versionCode) === String(versionCode));
  if (existing) {
    const sha256 = createHash("sha256").update(bundle).digest("hex");
    if (typeof existing.sha256 !== "string" || existing.sha256.toLowerCase() !== sha256) {
      throw new Error("同じ versionCode の登録済み AAB と SHA-256 が一致しません。");
    }
    log("登録済み AAB の SHA-256 が一致したため、再アップロードを省略します。");
  } else {
    const uploaded = await call(
      "AAB の送信",
      `/upload${path}/bundles?uploadType=media`,
      "POST",
      bundle,
    );
    if (String(uploaded?.versionCode) !== String(versionCode)) {
      throw new Error("アップロードした AAB の versionCode がリリースタグと一致しません。");
    }
  }
  const update = (state, allowDraft) =>
    call(
      "トラックの更新",
      path + "/tracks/" + track,
      "PUT",
      {
        track,
        releases: [
          {
            name: version,
            status: state,
            versionCodes: [String(versionCode)],
            releaseNotes: Object.entries(notes).map(([language, text]) => ({ language, text })),
          },
        ],
      },
      allowDraft,
    );
  const commit = (allowDraft) =>
    call("編集の確定", path + ":commit", "POST", undefined, allowDraft);
  const allowDraft = fallbackDraft && status !== "draft";
  // Play はトラック更新時と編集確定時のどちらでもドラフトを要求し得る。
  if ((await update(status, allowDraft)) === false || (await commit(allowDraft)) === false) {
    log("Google Play がドラフトを要求したため、draft で再試行します。");
    await update("draft", false);
    await commit(false);
  }
  log("Google Play の編集を確定しました。");
}

if (process.argv[1] === import.meta.filename) {
  try {
    const args = parseArgs(
      ["version", "version-code", "aab", "package-name", "track", "status", "service-account-file"],
      ["fallback-draft"],
    );
    await publishGooglePlay({
      version: args.version,
      versionCode: args["version-code"],
      aab: args.aab,
      packageName: args["package-name"],
      track: args.track,
      status: args.status,
      serviceAccountFile: args["service-account-file"],
      fallbackDraft: args["fallback-draft"],
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
