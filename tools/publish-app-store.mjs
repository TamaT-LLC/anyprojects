import { setTimeout as delay } from "node:timers/promises";
import {
  appIdentifier,
  decodeSecret,
  parseArgs,
  request,
  signJwt,
  validateVersion,
} from "./store-api.mjs";
import { readReleaseNotes } from "./store-release-notes.mjs";

const origin = "https://api.appstoreconnect.apple.com";
const reviewing = ["WAITING_FOR_REVIEW", "IN_REVIEW"];
const pending = [...reviewing, "CANCELING"];
const live = [
  "READY_FOR_SALE",
  "PENDING_DEVELOPER_RELEASE",
  "PROCESSING_FOR_APP_STORE",
  "PREORDER_READY_FOR_SALE",
];
const editable = [
  "PREPARE_FOR_SUBMISSION",
  "DEVELOPER_REJECTED",
  "REJECTED",
  "METADATA_REJECTED",
  "INVALID_BINARY",
];

function versionState({ attributes }) {
  const state = attributes.appStoreState ?? attributes.appVersionState;
  if (state === "READY_FOR_DISTRIBUTION") return "READY_FOR_SALE";
  if (state === "PROCESSING_FOR_DISTRIBUTION") return "PROCESSING_FOR_APP_STORE";
  return state;
}

export function appleJwt(env, iat = Math.floor(Date.now() / 1000)) {
  const { APPLE_API_KEY_ID: kid, APPLE_API_ISSUER_ID: iss, APPLE_API_KEY_BASE64 } = env;
  if (!/^[A-Za-z0-9]{10}$/.test(kid) || !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(iss)) {
    throw new Error("APPLE_API_KEY_ID または APPLE_API_ISSUER_ID が不正です。");
  }
  return signJwt(
    { alg: "ES256", kid, typ: "JWT" },
    { iss, iat, exp: iat + 900, aud: "appstoreconnect-v1" },
    decodeSecret(APPLE_API_KEY_BASE64, "-----BEGIN PRIVATE KEY-----"),
  );
}

function appleError(status, body, env, jwt, submitting) {
  const secrets = [
    jwt,
    env.APPLE_API_KEY_ID,
    env.APPLE_API_ISSUER_ID,
    env.APPLE_API_KEY_BASE64,
    decodeSecret(env.APPLE_API_KEY_BASE64, "-----BEGIN PRIVATE KEY-----"),
  ];
  function clean(value) {
    if (typeof value !== "string") return "";
    let text = value;
    for (const secret of secrets) text = text.replaceAll(secret, "[redacted]");
    return text
      .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*/gi, "[redacted]")
      .replace(/(?:authorization|bearer|access_token|assertion)\b[\s\S]*/gi, "[redacted]")
      .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[redacted]")
      .replace(/[\r\n]+/g, " ");
  }
  const lines = [`App Store Connect HTTP ${status}`];
  function appendErrors(errors, resource) {
    if (!Array.isArray(errors)) return;
    for (const error of errors) {
      const fields = [resource, error?.code, error?.title, error?.detail, error?.source?.pointer];
      lines.push("  " + fields.map(clean).filter(Boolean).join(" | "));
      for (const [path, nested] of Object.entries(error?.meta?.associatedErrors ?? {})) {
        appendErrors(nested, path);
      }
    }
  }
  appendErrors(body?.errors);
  if (submitting && [409, 422].includes(status)) {
    lines.push(
      "バージョン、ビルド、設定済みの言語情報は App Store Connect に保存済みです。上記の項目を修正して再提出してください。",
    );
  }
  return new Error(lines.join("\n"));
}

function appleClient({ env, baseUrl, fetchImpl, now, sleep }) {
  const base = URL.parse(baseUrl);
  if (base?.protocol !== "https:" || base.username || base.password)
    throw new Error("HTTPS の API 接続先が必要です。");
  let issuedAt;
  let token;
  async function call(path, method = "GET", data, submitting = false) {
    const url = URL.parse(path, base);
    if (
      url?.origin !== base.origin ||
      url.username ||
      url.password ||
      !url.pathname.startsWith("/v1/")
    ) {
      throw new Error("App Store Connect の接続先が不正です。");
    }
    for (let attempt = 0; ; attempt++) {
      const seconds = Math.floor(now() / 1000);
      if (!token || seconds - issuedAt >= 600) {
        token = appleJwt(env, seconds);
        issuedAt = seconds;
      }
      const result = await request(fetchImpl, url, {
        method,
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: data && JSON.stringify({ data }),
      });
      if (result.ok) return result.body;
      if (attempt >= 3 || ![429, 502, 503, 504].includes(result.status)) {
        throw appleError(result.status, result.body, env, token, submitting);
      }
      await sleep(1000 * 2 ** attempt);
    }
  }

  async function list(path, query = {}) {
    let next = path + "?" + new URLSearchParams(query);
    const data = [];
    const included = [];
    const seen = new Set();
    while (next) {
      if (seen.has(next) || seen.size >= 100)
        throw new Error("API のページ取得回数が上限に達しました。");
      seen.add(next);
      const page = await call(next);
      if (!Array.isArray(page?.data)) throw new Error("一覧の応答が不正です。");
      data.push(...page.data);
      included.push(...(page.included ?? []));
      next = page.links?.next;
    }
    return { data, included };
  }
  return { call, list };
}

async function findBuild(api, appId, { version, buildNumber, waitSeconds, sleep, now }) {
  const deadline = now() + waitSeconds * 1000;
  for (;;) {
    const { data, included } = await api.list("/v1/builds", {
      "filter[app]": appId,
      "filter[version]": buildNumber,
      include: "preReleaseVersion",
      limit: 50,
    });
    const matches = data.filter((build) => {
      const ref = build.relationships?.preReleaseVersion?.data;
      return (
        ref &&
        build.attributes.version === String(buildNumber) &&
        included.some(
          (pre) =>
            pre.type === "preReleaseVersions" &&
            pre.id === ref.id &&
            pre.attributes.version === version &&
            (!pre.attributes.platform || pre.attributes.platform === "IOS"),
        )
      );
    });
    if (matches.length !== 1) throw new Error("対象の TestFlight ビルドを一意に特定できません。");
    const build = matches[0];
    if (build.attributes.processingState === "VALID") return build;
    if (build.attributes.processingState !== "PROCESSING")
      throw new Error("TestFlight ビルドが無効です。処理結果を確認してください。");
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error("TestFlight の処理待ちがタイムアウトしました。");
    await sleep(Math.min(15000, remaining));
  }
}

const relationship = (type, id) => ({ data: { type, id } });

async function localize(api, versionId, notes) {
  const { data } = await api.list(`/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations`);
  const type = "appStoreVersionLocalizations";
  for (const locale of ["ja", "en-US", "en-GB", "en-AU"]) {
    const item = data.find((row) => row.attributes.locale === locale);
    const whatsNew = notes[locale === "ja" ? "ja-JP" : "en-US"];
    if (item) {
      if (item.attributes.whatsNew !== whatsNew) {
        await api.call(`/v1/${type}/${item.id}`, "PATCH", {
          type,
          id: item.id,
          attributes: { whatsNew },
        });
      }
    } else if (locale === "ja" || locale === "en-US") {
      await api.call("/v1/" + type, "POST", {
        type,
        attributes: { locale, whatsNew },
        relationships: { appStoreVersion: relationship("appStoreVersions", versionId) },
      });
    }
  }
}

function reviewSubmissions(api, appId) {
  return api.list(`/v1/apps/${appId}/reviewSubmissions`, {
    "filter[platform]": "IOS",
    include: "items",
  });
}

async function activeItems(api, submission, included) {
  const relation = submission.relationships?.items;
  const total = relation?.meta?.paging?.total;
  let items = relation?.data?.map((ref) =>
    included.find((item) => item.type === "reviewSubmissionItems" && item.id === ref.id),
  );
  if (
    !items ||
    relation.links?.next ||
    total > items.length ||
    items.some(
      (item) =>
        item?.attributes?.state !== "REMOVED" &&
        !Object.values(item?.relationships ?? {}).some((ref) => ref?.data),
    )
  ) {
    items = (
      await api.list(`/v1/reviewSubmissions/${submission.id}/items`, {
        include: "appStoreVersion",
      })
    ).data;
    if (
      total > items.length ||
      relation?.data?.some((ref) => !items.some((item) => item.id === ref.id))
    ) {
      throw new Error("審査項目をすべて取得できませんでした。");
    }
  }
  return items.filter((item) => item.attributes?.state !== "REMOVED");
}

function checkItems(items, versionId) {
  if (
    !versionId ||
    items.some((item) => item.relationships?.appStoreVersion?.data?.id !== versionId)
  ) {
    throw new Error("別の審査項目を含むため、App Store Connect で提出内容を確認してください。");
  }
}

async function withdrawReview(api, appId, version, { waitSeconds, now, sleep, log }) {
  const { data, included } = await reviewSubmissions(api, appId);
  const matches = [];
  for (const submission of data) {
    if (!pending.includes(submission.attributes.state)) continue;
    const items = await activeItems(api, submission, included);
    if (!items.some((item) => item.relationships?.appStoreVersion?.data?.id === version.id))
      continue;
    checkItems(items, version.id);
    matches.push(submission);
  }
  if (matches.length !== 1 || !matches[0].id) {
    throw new Error("取り下げる審査を一意に特定できません。App Store Connect で確認してください。");
  }
  const { id, attributes } = matches[0];
  if (attributes.state !== "CANCELING" && versionState(version) !== "CANCELING") {
    await api.call(`/v1/reviewSubmissions/${id}`, "PATCH", {
      type: "reviewSubmissions",
      id,
      attributes: { canceled: true },
    });
  }
  log(`バージョン ${version.attributes.versionString} の審査取り下げを待っています。`);
  const deadline = now() + Math.min(waitSeconds, 120) * 1000;
  for (;;) {
    const { data: updated } = await api.call(`/v1/appStoreVersions/${version.id}`);
    if (
      updated.id !== version.id ||
      updated.attributes.versionString !== version.attributes.versionString
    ) {
      throw new Error("取り下げ中に対象バージョンが変わりました。");
    }
    if (editable.includes(versionState(updated))) return updated;
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error("審査の取り下げ待ちがタイムアウトしました。");
    await sleep(Math.min(5000, remaining));
  }
}

async function submit(api, appId, versionId) {
  const type = "reviewSubmissions";
  const { data, included } = await reviewSubmissions(api, appId);
  let submission = data.find((s) => s.attributes.state === "READY_FOR_REVIEW");
  let items = [];
  if (submission) {
    items = await activeItems(api, submission, included);
    checkItems(items, versionId);
  } else {
    submission = (
      await api.call("/v1/" + type, "POST", {
        type,
        attributes: { platform: "IOS" },
        relationships: { app: relationship("apps", appId) },
      })
    ).data;
  }
  const id = submission.id;
  if (!items.length) {
    await api.call("/v1/reviewSubmissionItems", "POST", {
      type: "reviewSubmissionItems",
      relationships: {
        reviewSubmission: relationship(type, id),
        appStoreVersion: relationship("appStoreVersions", versionId),
      },
    });
  }
  await api.call(`/v1/${type}/${id}`, "PATCH", { type, id, attributes: { submitted: true } }, true);
}

export async function publishAppStore({
  version,
  buildNumber,
  bundleId = appIdentifier,
  releaseType = "AFTER_APPROVAL",
  waitSeconds = 900,
  usesNonExemptEncryption,
  submitForReview = false,
  supersedePendingReview = false,
  baseUrl = origin,
  fetchImpl = fetch,
  env = process.env,
  now = Date.now,
  sleep = delay,
  log = console.log,
}) {
  validateVersion(version, buildNumber);
  if (
    !Number.isSafeInteger(waitSeconds) ||
    waitSeconds < 0 ||
    typeof supersedePendingReview !== "boolean" ||
    !["MANUAL", "AFTER_APPROVAL"].includes(releaseType) ||
    ![true, false, undefined].includes(usesNonExemptEncryption)
  )
    throw new Error("iOS の送信設定が不正です。");
  const notes = readReleaseNotes(version);
  const api = appleClient({ env, baseUrl, fetchImpl, now, sleep });
  const apps = await api.list("/v1/apps", { "filter[bundleId]": bundleId });
  if (apps.data.length !== 1) throw new Error("Bundle ID に一致するアプリを一意に特定できません。");
  const appId = apps.data[0].id;
  const build = await findBuild(api, appId, { version, buildNumber, waitSeconds, sleep, now });
  const { data: versions } = await api.list(`/v1/apps/${appId}/appStoreVersions`, {
    "filter[platform]": "IOS",
    limit: 50,
  });
  const current = versions.find((v) => v.attributes.versionString === version);
  if (current && [...live, ...reviewing].includes(versionState(current))) {
    const assigned = await api.call(`/v1/appStoreVersions/${current.id}/relationships/build`);
    if (assigned?.data?.id && assigned.data.id === build.id) {
      log("対象バージョンは提出済みです。変更せず終了します。");
      return;
    }
    if (!supersedePendingReview || !assigned?.data?.id || live.includes(versionState(current))) {
      throw new Error(
        "提出済みの版に指定のビルドが割り当てられていません。App Store Connect で確認してください。",
      );
    }
  }
  const hasPriorLiveVersion = versions.some((v) => live.includes(versionState(v)));
  const candidates = versions.filter(
    (v) =>
      v === current ||
      (!current && editable.includes(versionState(v))) ||
      (supersedePendingReview && pending.includes(versionState(v))),
  );
  if (supersedePendingReview && candidates.length > 1) {
    throw new Error("置き換えるバージョンを一意に特定できません。");
  }
  let draft = candidates[0];
  if (supersedePendingReview && draft && pending.includes(versionState(draft))) {
    draft = await withdrawReview(api, appId, draft, { waitSeconds, now, sleep, log });
  }
  if (!supersedePendingReview && hasPriorLiveVersion && !current && draft) {
    throw new Error(
      "別バージョンの下書きがあります。App Store Connect で提出対象を確認してください。",
    );
  }
  if (
    draft &&
    !editable.includes(versionState(draft)) &&
    versionState(draft) !== "READY_FOR_REVIEW"
  ) {
    throw new Error("対象バージョンは編集できません。App Store Connect で状態を確認してください。");
  }
  if (usesNonExemptEncryption === undefined) {
    if (build.attributes.usesNonExemptEncryption === null)
      log("輸出申告は未設定です。暗号利用の回答を変更せずに続行します。");
  } else if (usesNonExemptEncryption !== build.attributes.usesNonExemptEncryption) {
    await api.call("/v1/builds/" + build.id, "PATCH", {
      type: "builds",
      id: build.id,
      attributes: { usesNonExemptEncryption },
    });
  }

  const type = "appStoreVersions";
  let id = draft?.id;
  if (!draft) {
    id = (
      await api.call("/v1/" + type, "POST", {
        type,
        attributes: { platform: "IOS", versionString: version, releaseType },
        relationships: { app: relationship("apps", appId) },
      })
    ).data.id;
  } else {
    const attributes = {};
    if (draft.attributes.versionString !== version) attributes.versionString = version;
    if (draft.attributes.releaseType !== releaseType) attributes.releaseType = releaseType;
    if (Object.keys(attributes).length) {
      await api.call(`/v1/${type}/${id}`, "PATCH", { type, id, attributes });
    }
  }
  if (hasPriorLiveVersion) await localize(api, id, notes);
  else log("App Store への初回提出のため「新機能」(whatsNew) を設定しません。");
  const buildPath = `/v1/${type}/${id}/relationships/build`;
  if (!draft || (await api.call(buildPath)).data?.id !== build.id) {
    await api.call(buildPath, "PATCH", { type: "builds", id: build.id });
  }
  if (submitForReview) await submit(api, appId, id);
  log(submitForReview ? "App Review に提出しました。" : "バージョンとビルドを保存しました。");
}

if (process.argv[1] === import.meta.filename) {
  try {
    const args = parseArgs(
      [
        "version",
        "build-number",
        "bundle-id",
        "release-type",
        "wait-processing-seconds",
        "uses-non-exempt-encryption",
      ],
      ["submit-for-review", "supersede-pending-review"],
    );
    const encryption = args["uses-non-exempt-encryption"];
    if (![undefined, "true", "false", "unset"].includes(encryption))
      throw new Error("暗号利用の指定が不正です。");
    await publishAppStore({
      version: args.version,
      buildNumber: args["build-number"],
      bundleId: args["bundle-id"],
      releaseType: args["release-type"],
      waitSeconds: Number(args["wait-processing-seconds"] ?? 900),
      usesNonExemptEncryption:
        encryption === "unset" || encryption === undefined ? undefined : encryption === "true",
      submitForReview: args["submit-for-review"],
      supersedePendingReview: args["supersede-pending-review"],
    });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
