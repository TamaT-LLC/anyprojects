import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { appleJwt, publishAppStore } from "./publish-app-store.mjs";
import { googleJwt, publishGooglePlay } from "./publish-google-play.mjs";
import { parseReleaseNotes, readReleaseNotes } from "./store-release-notes.mjs";

const version = "0.6.1";
const kit = readFileSync(
  new URL("../docs/store/play-store-and-app-store.md", import.meta.url),
  "utf8",
);
const notes = readReleaseNotes(version);
const base64 = (text) => Buffer.from(text).toString("base64");
const pem = (key) => key.export({ format: "pem", type: "pkcs8" });
const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const env = {
  APPLE_API_KEY_BASE64: pem(ec.privateKey),
  APPLE_API_KEY_ID: "A123456789",
  APPLE_API_ISSUER_ID: "00000000-1234-1234-1234-000000000000",
};
const account = { client_email: "test@example.invalid", private_key: pem(rsa.privateKey) };

test("提出キットの日英原稿と審査メモは改行込みの見出し文字数と一致する", () => {
  assert.deepEqual(Object.keys(notes), ["ja-JP", "en-US"]);
  for (const text of Object.values(notes)) {
    assert.ok(text.startsWith("v0.6.1\n") && text.length <= 500 && text.includes("Coordinator"));
  }
  const blocks = [...kit.matchAll(/（(\d+)\/500 文字）\n\n```text\n([\s\S]*?)\n```/g)];
  assert.equal(blocks.length, 4);
  for (const [, length, text] of blocks)
    assert.ok(text.length === Number(length) && text.length <= 500);
  assert.deepEqual(parseReleaseNotes(kit.replaceAll("\n", "\r\n")), notes);
  assert.throws(() => readReleaseNotes("0.6.2"), /バージョン/);
  assert.throws(() => parseReleaseNotes(kit.replace("## ja-JP", "## ja")), /ja-JP/);
  for (const value of [" ", "😀".repeat(251)]) {
    assert.throws(() => parseReleaseNotes(kit.replace(notes["en-US"], value)), /文字数/);
  }
});

function verifyJwt(jwt, key) {
  const [header, body, sig] = jwt.split(".");
  const signature = Buffer.from(sig, "base64url");
  assert.ok(verify("sha256", Buffer.from(header + "." + body), key, signature));
  const decode = (s) => JSON.parse(Buffer.from(s, "base64url"));
  return { header: decode(header), claims: decode(body), length: signature.length };
}

test("Apple は PEM と Base64 の両方で ES256 の 64 バイト署名を生成する", () => {
  for (const value of [env.APPLE_API_KEY_BASE64, base64(env.APPLE_API_KEY_BASE64)]) {
    const jwt = appleJwt({ ...env, APPLE_API_KEY_BASE64: value }, 100);
    const result = verifyJwt(jwt, { key: ec.publicKey, dsaEncoding: "ieee-p1363" });
    assert.equal(result.length, 64);
    assert.deepEqual(result.header, { alg: "ES256", kid: env.APPLE_API_KEY_ID, typ: "JWT" });
    assert.deepEqual(result.claims, {
      iss: env.APPLE_API_ISSUER_ID,
      iat: 100,
      exp: 1000,
      aud: "appstoreconnect-v1",
    });
  }
  for (const name of Object.keys(env)) {
    assert.throws(
      () => appleJwt({ ...env, [name]: "private-value" }),
      (error) => !error.message.includes("private-value"),
    );
  }
  assert.throws(() => appleJwt({ ...env, APPLE_API_KEY_BASE64: pem(rsa.privateKey) }), /秘密鍵/);
});

function storeVersion(versionString, appStoreState, id = "v") {
  return { id, attributes: { versionString, appStoreState, releaseType: "MANUAL" } };
}
const prior = storeVersion("0.4.0", "READY_FOR_SALE", "old");
const draft = storeVersion("0.4.1", "PREPARE_FOR_SUBMISSION");

function appleMock({
  versions = [prior],
  states = ["VALID"],
  attachedBuild = null,
  submissions = [],
  included = [],
  polledVersions = [],
  reviewItems = [],
  failure,
} = {}) {
  const calls = [];
  const logs = [];
  const iats = new Set();
  let clock = 0;
  const fetchImpl = async (url, options) => {
    const token = options.headers.Authorization.slice(7);
    iats.add(verifyJwt(token, { key: ec.publicKey, dsaEncoding: "ieee-p1363" }).claims.iat);
    const route = options.method + " " + url.pathname;
    calls.push({
      route,
      query: Object.fromEntries(url.searchParams),
      data: options.body && JSON.parse(options.body).data,
    });
    switch (route) {
      case "GET /v1/apps":
        return Response.json({ data: [{ id: "app" }] });
      case "GET /v1/builds":
        return Response.json({
          data: [
            {
              id: "b",
              attributes: {
                version: "10",
                processingState: states.shift(),
                usesNonExemptEncryption: null,
              },
              relationships: { preReleaseVersion: { data: { id: "pre" } } },
            },
          ],
          included: [
            { type: "preReleaseVersions", id: "other", attributes: { version: "0.4.0" } },
            { type: "preReleaseVersions", id: "pre", attributes: { version, platform: "IOS" } },
          ],
        });
      case "GET /v1/apps/app/appStoreVersions":
        return Response.json({ data: versions });
      case "GET /v1/appStoreVersions/v":
        return Response.json({ data: polledVersions.shift() });
      case "GET /v1/reviewSubmissions/pending/items":
        return Response.json({ data: reviewItems });
      case "POST /v1/appStoreVersions":
        return Response.json({ data: { id: "v" } });
      case "GET /v1/appStoreVersions/v/relationships/build":
        return Response.json({ data: attachedBuild });
      case "GET /v1/appStoreVersions/v/appStoreVersionLocalizations":
        return Response.json({
          data: ["ja", "en-GB", "en-AU", "fr"].map((locale) => ({
            id: locale,
            attributes: { locale },
          })),
        });
      case "GET /v1/apps/app/reviewSubmissions":
        return Response.json({ data: submissions, included });
      case "POST /v1/reviewSubmissions":
        return Response.json({ data: { id: "s" } });
      case "PATCH /v1/reviewSubmissions/s":
        if (failure)
          return Response.json(
            {
              errors: [
                {
                  code: "STATE_ERROR.ENTITY_STATE_INVALID",
                  title: "Invalid submission",
                  meta: {
                    associatedErrors: {
                      "/v1/appStoreVersions/v": [
                        {
                          code: "REQUIRED",
                          title: "Export compliance",
                          detail: "Answer encryption questions",
                          source: { pointer: "/data/attributes/usesNonExemptEncryption" },
                        },
                        { code: "AGE", detail: "Complete age rating" },
                      ],
                      "/v1/appStoreReviewDetails/r": [
                        {
                          code: "PHONE",
                          detail: "Phone required. Authorization: Bearer " + token,
                          meta: {
                            associatedErrors: {
                              "/v1/apps/app": [
                                { code: "APP", detail: "Set category", source: { pointer: token } },
                              ],
                            },
                          },
                        },
                      ],
                    },
                  },
                },
                {
                  code: "MISSING",
                  title: "Screenshots",
                  detail: "Add images",
                  source: { pointer: "/data/images" },
                },
                {
                  code: "CONTACT",
                  title: "Review contact",
                  detail: "Email required. Authorization: Bearer " + token,
                },
              ],
            },
            { status: failure },
          );
        break;
    }
    return new Response(null, { status: 204 });
  };
  return {
    calls,
    logs,
    iats,
    run: (options = {}) =>
      publishAppStore({
        version,
        buildNumber: 10,
        env,
        fetchImpl,
        submitForReview: true,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
        log: (line) => logs.push(line),
        ...options,
      }),
  };
}

test("更新では処理済みビルドを待ち、既存言語の更新と不足言語の作成後に提出する", async () => {
  const { run, calls, iats, logs } = appleMock({
    states: [...Array(40).fill("PROCESSING"), "VALID"],
  });
  await run();
  assert.deepEqual([...iats], [0, 600]);
  assert.equal(calls[0].query["filter[bundleId]"], "com.tamat.anyprojects.mobile");
  assert.deepEqual(calls[1].query, {
    "filter[app]": "app",
    "filter[version]": "10",
    include: "preReleaseVersion",
    limit: "50",
  });
  assert.ok(logs.some((line) => line.includes("未設定")));
  const writes = calls.filter(({ route }) => !route.startsWith("GET"));
  assert.deepEqual(
    writes.map((c) => c.route),
    [
      "POST /v1/appStoreVersions",
      "PATCH /v1/appStoreVersionLocalizations/ja",
      "POST /v1/appStoreVersionLocalizations",
      "PATCH /v1/appStoreVersionLocalizations/en-GB",
      "PATCH /v1/appStoreVersionLocalizations/en-AU",
      "PATCH /v1/appStoreVersions/v/relationships/build",
      "POST /v1/reviewSubmissions",
      "POST /v1/reviewSubmissionItems",
      "PATCH /v1/reviewSubmissions/s",
    ],
  );
  assert.deepEqual(writes[0].data.attributes, {
    platform: "IOS",
    versionString: version,
    releaseType: "AFTER_APPROVAL",
  });
  assert.equal(writes[1].data.attributes.whatsNew, notes["ja-JP"]);
  assert.equal(writes[2].data.attributes.locale, "en-US");
  for (const call of writes.slice(2, 5))
    assert.equal(call.data.attributes.whatsNew, notes["en-US"]);
  assert.deepEqual(writes[5].data, { type: "builds", id: "b" });
  assert.equal(writes[7].data.relationships.appStoreVersion.data.id, "v");
  assert.equal(writes[7].data.relationships.reviewSubmission.data.id, "s");
  assert.deepEqual(writes[8].data.attributes, { submitted: true });
});

test("初回は新機能を送らず、下書きの版を変更して提出する", async () => {
  const { run, calls, logs } = appleMock({ versions: [draft] });
  await run({ usesNonExemptEncryption: false });
  const writes = calls.filter((c) => c.data);
  assert.equal(writes[0].data.attributes.usesNonExemptEncryption, false);
  assert.equal(writes[1].route, "PATCH /v1/appStoreVersions/v");
  assert.equal(writes[1].data.attributes.versionString, version);
  assert.ok(logs.some((line) => line.includes("初回")));
  assert.ok(!calls.some((c) => c.route.includes("Localizations")));
  assert.equal(writes[2].data.id, "b");
  assert.equal(writes.at(-1).data.attributes.submitted, true);
});

test("提出済みの版とビルドが一致すれば暗号情報も含めて書き込まない", async () => {
  for (const state of ["WAITING_FOR_REVIEW", "IN_REVIEW", "READY_FOR_SALE"]) {
    const { run, calls } = appleMock({
      versions: [storeVersion(version, state)],
      attachedBuild: { type: "builds", id: "b" },
    });
    await run({ usesNonExemptEncryption: true });
    assert.equal(calls.at(-1).route, "GET /v1/appStoreVersions/v/relationships/build");
    assert.ok(calls.every((c) => c.route.startsWith("GET")));
  }
});

test("提出済みの版が別ビルドまたは未割り当てなら書き込まず失敗する", async () => {
  for (const state of ["WAITING_FOR_REVIEW", "IN_REVIEW", "READY_FOR_DISTRIBUTION"]) {
    for (const attachedBuild of [{ type: "builds", id: "build-8" }, null]) {
      const { run, calls } = appleMock({ versions: [storeVersion(version, state)], attachedBuild });
      await assert.rejects(run({ usesNonExemptEncryption: true }), /提出済み.*ビルド/);
      assert.equal(calls.at(-1).route, "GET /v1/appStoreVersions/v/relationships/build");
      assert.ok(calls.every((c) => c.route.startsWith("GET")));
    }
  }
});

test("公開済みの版があれば別バージョンの下書きも輸出申告も変更しない", async () => {
  for (const state of ["PREPARE_FOR_SUBMISSION", "DEVELOPER_REJECTED", "METADATA_REJECTED"]) {
    const { run, calls } = appleMock({
      versions: [prior, storeVersion("0.7.0", state)],
    });
    await assert.rejects(run({ usesNonExemptEncryption: false }), /別.*下書き/);
    assert.ok(calls.every((c) => c.route.startsWith("GET")));
  }
});

function pendingReview(state = "WAITING_FOR_REVIEW", extra = []) {
  const item = {
    type: "reviewSubmissionItems",
    id: "version",
    relationships: { appStoreVersion: { data: { type: "appStoreVersions", id: "v" } } },
  };
  const included = [item, ...extra];
  const refs = included.map(({ type, id }) => ({ type, id }));
  return {
    submissions: [
      { id: "pending", attributes: { state }, relationships: { items: { data: refs } } },
    ],
    included,
  };
}

test("旧版の審査を取り下げ、編集可能になってから同じ版 ID で更新・初回提出する", async () => {
  for (const published of [true, false]) {
    const pending = storeVersion("0.5.0", "WAITING_FOR_REVIEW");
    const removed = {
      type: "reviewSubmissionItems",
      id: "removed",
      attributes: { state: "REMOVED" },
    };
    const { run, calls } = appleMock({
      versions: published ? [prior, pending] : [pending],
      ...pendingReview("WAITING_FOR_REVIEW", [removed]),
      polledVersions: [pending, storeVersion("0.5.0", "DEVELOPER_REJECTED")],
      attachedBuild: { type: "builds", id: "build-9" },
    });
    await run({ supersedePendingReview: true, submitForReview: true });
    assert.deepEqual(calls[3].query, { "filter[platform]": "IOS", include: "items" });
    assert.deepEqual(
      calls.slice(3, 8).map((c) => c.route),
      [
        "GET /v1/apps/app/reviewSubmissions",
        "PATCH /v1/reviewSubmissions/pending",
        "GET /v1/appStoreVersions/v",
        "GET /v1/appStoreVersions/v",
        "PATCH /v1/appStoreVersions/v",
      ],
    );
    assert.deepEqual(calls[4].data, {
      type: "reviewSubmissions",
      id: "pending",
      attributes: { canceled: true },
    });
    assert.deepEqual(calls[7].data, {
      type: "appStoreVersions",
      id: "v",
      attributes: { versionString: version, releaseType: "AFTER_APPROVAL" },
    });
    assert.ok(!calls.some((c) => c.route === "POST /v1/appStoreVersions"));
    const localized = calls.flatMap((c) => c.data?.attributes?.whatsNew ?? []);
    assert.deepEqual(
      localized,
      published ? [notes["ja-JP"], notes["en-US"], notes["en-US"], notes["en-US"]] : [],
    );
    assert.deepEqual(
      calls.slice(-5).map((c) => c.route),
      [
        "PATCH /v1/appStoreVersions/v/relationships/build",
        "GET /v1/apps/app/reviewSubmissions",
        "POST /v1/reviewSubmissions",
        "POST /v1/reviewSubmissionItems",
        "PATCH /v1/reviewSubmissions/s",
      ],
    );
    assert.deepEqual(calls.at(-5).data, { type: "builds", id: "b" });
    assert.equal(calls.at(-2).data.relationships.appStoreVersion.data.id, "v");
    assert.equal(calls.at(-2).data.relationships.reviewSubmission.data.id, "s");
    assert.deepEqual(calls.at(-1).data.attributes, { submitted: true });
  }
});

test("審査中の同一版は同じビルドなら何もせず、別ビルドなら差し替える", async () => {
  for (const id of ["b", "build-9"]) {
    const { run, calls } = appleMock({
      versions: [storeVersion(version, "IN_REVIEW")],
      attachedBuild: { type: "builds", id },
      ...pendingReview("IN_REVIEW"),
      polledVersions: [storeVersion(version, "DEVELOPER_REJECTED")],
    });
    await run({ supersedePendingReview: true });
    if (id === "b") {
      assert.equal(calls.length, 4);
      assert.ok(calls.every((c) => c.route.startsWith("GET")));
    } else {
      assert.deepEqual(calls[5].data.attributes, { canceled: true });
      assert.deepEqual(
        calls.find((c) => c.route === "PATCH /v1/appStoreVersions/v/relationships/build").data,
        { type: "builds", id: "b" },
      );
      assert.deepEqual(calls.at(-1).data.attributes, { submitted: true });
    }
  }
});

test("審査の取り下げ中は再送せず、期限までに編集可能にならなければ書き込まない", async () => {
  const pending = storeVersion("0.5.0", "IN_REVIEW");
  const { run, calls } = appleMock({
    versions: [pending],
    ...pendingReview("CANCELING"),
    polledVersions: [pending, pending],
  });
  await assert.rejects(
    run({ supersedePendingReview: true, waitSeconds: 1 }),
    /取り下げ待ち.*タイムアウト/,
  );
  assert.equal(calls.filter((c) => c.route === "GET /v1/appStoreVersions/v").length, 2);
  assert.ok(calls.every((c) => c.route.startsWith("GET")));
});

test("別の審査項目が同じ提出に含まれる場合は一覧が省略されていても取り下げない", async () => {
  for (const partial of [false, true]) {
    const review = pendingReview("IN_REVIEW", [
      {
        type: "reviewSubmissionItems",
        id: "event",
        relationships: { appEvent: { data: { id: "event" } } },
      },
    ]);
    const items = review.submissions[0].relationships.items;
    if (partial) {
      items.data.pop();
      items.meta = { paging: { total: 2 } };
    }
    const { run, calls } = appleMock({
      versions: [prior, storeVersion("0.5.0", "IN_REVIEW")],
      ...review,
      reviewItems: review.included,
    });
    await assert.rejects(
      run({ supersedePendingReview: true, usesNonExemptEncryption: true }),
      /別の審査項目/,
    );
    assert.ok(calls.every((c) => c.route.startsWith("GET")));
    assert.equal(
      calls.some((c) => c.route.endsWith("/pending/items")),
      partial,
    );
  }
});

test("取り下げ対象が別の版、削除済み、または複数の提出に該当するときは変更しない", async () => {
  for (const kind of ["other", "removed", "duplicate"]) {
    const review = pendingReview();
    if (kind === "other") review.included[0].relationships.appStoreVersion.data.id = "other";
    if (kind === "removed") review.included[0].attributes = { state: "REMOVED" };
    if (kind === "duplicate") review.submissions.push({ ...review.submissions[0], id: "second" });
    const { run, calls } = appleMock({
      versions: [storeVersion("0.5.0", "WAITING_FOR_REVIEW")],
      ...review,
    });
    await assert.rejects(run({ supersedePendingReview: true }), /一意に特定/);
    assert.ok(calls.every((c) => c.route.startsWith("GET")));
  }
});

test("上書き指定でも公開済みの版やビルド未確認の同一版は取り下げない", async () => {
  for (const state of ["READY_FOR_SALE", "IN_REVIEW"]) {
    const { run, calls } = appleMock({
      versions: [storeVersion(version, state)],
      attachedBuild: state === "IN_REVIEW" ? null : { type: "builds", id: "build-9" },
      ...pendingReview(),
    });
    await assert.rejects(run({ supersedePendingReview: true }), /提出済み.*ビルド/);
    assert.ok(calls.every((c) => c.route.startsWith("GET")));
  }
});

test("上書き指定時は公開済みの版があっても既存の下書きを再利用する", async () => {
  const { run, calls } = appleMock({ versions: [prior, draft] });
  await run({ supersedePendingReview: true, submitForReview: false });
  assert.equal(calls[3].route, "PATCH /v1/appStoreVersions/v");
  assert.equal(calls[3].data.attributes.versionString, version);
  assert.ok(calls.some((c) => c.data?.attributes?.whatsNew === notes["ja-JP"]));
  assert.ok(!calls.some((c) => c.route.includes("reviewSubmission")));
});

test("メタデータ却下後は同じ版・ビルドと提出待ちの審査項目を再利用する", async () => {
  const item = { type: "reviewSubmissionItems", id: "keep" };
  const removed = { type: "reviewSubmissionItems", id: "removed" };
  const { run, calls } = appleMock({
    versions: [storeVersion(version, "METADATA_REJECTED")],
    attachedBuild: { type: "builds", id: "b" },
    submissions: [
      { id: "old", attributes: { state: "UNRESOLVED_ISSUES" } },
      {
        id: "s",
        attributes: { state: "READY_FOR_REVIEW" },
        relationships: { items: { data: [removed, item] } },
      },
    ],
    included: [
      { ...removed, attributes: { state: "REMOVED" } },
      {
        ...item,
        attributes: { state: "READY_FOR_REVIEW" },
        relationships: { appStoreVersion: { data: { id: "v" } } },
      },
    ],
  });
  await run({ releaseType: "MANUAL" });
  assert.ok(calls.some((c) => c.route === "GET /v1/appStoreVersions/v/relationships/build"));
  assert.deepEqual(
    calls.filter((c) => c.data).map((c) => c.route),
    ["PATCH /v1/reviewSubmissions/s"],
  );
  assert.deepEqual(calls.at(-1).data.attributes, { submitted: true });
});

test("削除済みの審査項目は再追加し、公開方法だけの変更に版番号を含めない", async () => {
  const item = { type: "reviewSubmissionItems", id: "i" };
  const { run, calls } = appleMock({
    versions: [storeVersion(version, "METADATA_REJECTED")],
    attachedBuild: { type: "builds", id: "b" },
    submissions: [
      {
        id: "s",
        attributes: { state: "READY_FOR_REVIEW" },
        relationships: { items: { data: [item] } },
      },
    ],
    included: [
      {
        ...item,
        attributes: { state: "REMOVED" },
        relationships: { appStoreVersion: { data: { id: "v" } } },
      },
    ],
  });
  await run();
  const writes = calls.filter((c) => c.data);
  assert.deepEqual(
    writes.map((c) => c.route),
    [
      "PATCH /v1/appStoreVersions/v",
      "POST /v1/reviewSubmissionItems",
      "PATCH /v1/reviewSubmissions/s",
    ],
  );
  assert.deepEqual(writes[0].data.attributes, { releaseType: "AFTER_APPROVAL" });
});

test("無効なバイナリは差し替え、提出待ちでない審査は再利用しない", async () => {
  for (const state of ["UNRESOLVED_ISSUES", "CANCELING", "COMPLETE"]) {
    const { run, calls } = appleMock({
      versions: [storeVersion(version, "INVALID_BINARY")],
      attachedBuild: { type: "builds", id: "old" },
      submissions: [{ id: "previous", attributes: { state } }],
    });
    await run({ releaseType: "MANUAL" });
    const writes = calls.filter((c) => c.data);
    assert.deepEqual(
      writes.map((c) => c.route),
      [
        "PATCH /v1/appStoreVersions/v/relationships/build",
        "POST /v1/reviewSubmissions",
        "POST /v1/reviewSubmissionItems",
        "PATCH /v1/reviewSubmissions/s",
      ],
    );
    assert.equal(writes[0].data.id, "b");
  }
});

test("提出待ちの同一項目を再利用し、他の審査項目があれば止める", async () => {
  for (const id of ["v", "other"]) {
    const item = { type: "reviewSubmissionItems", id: "i" };
    const { run, calls } = appleMock({
      versions: [prior, storeVersion(version, "READY_FOR_REVIEW")],
      submissions: [
        {
          id: "s",
          attributes: { state: "READY_FOR_REVIEW" },
          relationships: { items: { data: [item] } },
        },
      ],
      included: [{ ...item, relationships: { appStoreVersion: { data: { id } } } }],
    });
    if (id === "other") await assert.rejects(run(), /別の審査項目/);
    else await run();
    assert.ok(!calls.some((c) => c.route.startsWith("POST /v1/review")));
    assert.equal(calls.at(-1).route === "PATCH /v1/reviewSubmissions/s", id === "v");
  }
});

test("保存のみの場合は審査を開始せず、公開済みバージョンの新しい状態名も認識する", async () => {
  const { run, calls } = appleMock({
    versions: [
      {
        id: "old",
        attributes: { versionString: "0.4.0", appVersionState: "READY_FOR_DISTRIBUTION" },
      },
      storeVersion(version, "PREPARE_FOR_SUBMISSION"),
    ],
  });
  await run({ submitForReview: false, releaseType: "MANUAL", usesNonExemptEncryption: true });
  assert.equal(
    calls.find((c) => c.route === "PATCH /v1/builds/b").data.attributes.usesNonExemptEncryption,
    true,
  );
  assert.ok(calls.some((c) => c.route.includes("Localizations")));
  assert.ok(!calls.some((c) => c.route.includes("reviewSubmission")));
  assert.ok(!calls.some((c) => c.route === "PATCH /v1/appStoreVersions/v"));
  assert.equal(calls.at(-1).route, "PATCH /v1/appStoreVersions/v/relationships/build");
});

test("409 と 422 はすべての修正箇所を通知し認証情報を伏せる", async () => {
  for (const failure of [409, 422]) {
    await assert.rejects(
      appleMock({ failure }).run(),
      ({ message }) =>
        message.includes(String(failure)) &&
        message.includes("MISSING | Screenshots | Add images | /data/images") &&
        message.includes("CONTACT | Review contact | Email required") &&
        message.includes("保存済み") &&
        !/Authorization|Bearer|eyJ|PRIVATE KEY/i.test(message),
    );
  }
});

test("審査エラーの associatedErrors はリソース別に再帰表示し、詳細とポインターの認証情報を伏せる", async () => {
  for (const failure of [409, 422]) {
    await assert.rejects(
      appleMock({ failure }).run(),
      ({ message }) =>
        message.includes("STATE_ERROR.ENTITY_STATE_INVALID | Invalid submission") &&
        message.includes(
          "/v1/appStoreVersions/v | REQUIRED | Export compliance | Answer encryption questions | /data/attributes/usesNonExemptEncryption",
        ) &&
        message.includes("/v1/appStoreVersions/v | AGE | Complete age rating") &&
        message.includes("/v1/appStoreReviewDetails/r | PHONE | Phone required.") &&
        message.includes("/v1/apps/app | APP | Set category | [redacted]") &&
        !/Authorization|Bearer|eyJ|PRIVATE KEY/i.test(message),
    );
  }
});

test("ビルド不一致・失敗・処理待ち期限では書き込まない", async () => {
  for (const state of ["FAILED", "INVALID", "PROCESSING", "VALID"]) {
    const { run, calls } = appleMock({ states: [state] });
    await assert.rejects(
      run({ waitSeconds: 0, buildNumber: state === "VALID" ? 9 : 10 }),
      /TestFlight/,
    );
    assert.equal(calls.length, 2);
  }
});

test("一時障害は計4回まで。HTTPS と同一オリジンを強制しリダイレクトを禁止する", async () => {
  const { run } = appleMock();
  let count = 0;
  const fetchImpl = async (url, options) => {
    assert.equal(url.origin, "https://mock.invalid");
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.redirect, "error");
    return new Response("retry", { status: [429, 502, 503, 504][count++] });
  };
  await assert.rejects(run({ baseUrl: "http://mock.invalid", fetchImpl }), /HTTPS/);
  await assert.rejects(run({ baseUrl: "https://mock.invalid", fetchImpl }), /504/);
  assert.equal(count, 4);
  await assert.rejects(
    run({
      fetchImpl: async () =>
        Response.json({ data: [], links: { next: "https://other.invalid/v1/apps" } }),
    }),
    /接続先/,
  );
  await assert.rejects(
    run({
      fetchImpl: async () => {
        throw new Error("Authorization: Bearer test-placeholder");
      },
    }),
    (e) => !/Authorization|Bearer|test-placeholder/.test(e.message),
  );
});

test("Google の OAuth アサーションは RS256 署名で Publisher スコープだけを要求する", () => {
  const { header, claims } = verifyJwt(googleJwt(account, 10), rsa.publicKey);
  assert.equal(header.alg, "RS256");
  assert.deepEqual(claims, {
    iat: 10,
    exp: 3610,
    iss: account.client_email,
    scope: "https://www.googleapis.com/auth/androidpublisher",
    aud: "https://oauth2.googleapis.com/token",
  });
  assert.throws(() => googleJwt({ ...account, client_email: "invalid" }), /client_email/);
  assert.throws(() => googleJwt({ ...account, private_key: pem(ec.privateKey) }), /秘密鍵/);
});

const playBundle = Buffer.from("PK\x03\x04example");
const playSha256 = createHash("sha256").update(playBundle).digest("hex");

function playMock(
  t,
  { code = 10, bundles = [], message = "Only draft releases are allowed.", failCommit = false } = {},
) {
  const folder = mkdtempSync(
    join(process.env.TMPDIR ?? process.env.TEMP ?? "/tmp", "publish-test-"),
  );
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const aab = join(folder, "app.aab");
  writeFileSync(aab, playBundle);
  const calls = [];
  const logs = [];
  let rejected = false;
  const fetchImpl = async (url, { method, headers, body }) => {
    const path = new URL(url).pathname;
    if (url === "https://oauth2.googleapis.com/token") {
      verifyJwt(body.get("assertion"), rsa.publicKey);
      assert.equal(body.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
      return Response.json({ access_token: "ephemeral" });
    }
    assert.ok(headers.Authorization === "Bearer ephemeral");
    assert.equal(new URL(url).origin, "https://androidpublisher.googleapis.com");
    const upload = path.startsWith("/upload/");
    calls.push({ route: method + " " + path, data: !upload && body && JSON.parse(body) });
    if (path.endsWith("/edits")) return Response.json({ id: "edit" });
    if (method === "GET" && path.endsWith("/bundles")) {
      assert.equal(body, undefined);
      return Response.json({ bundles });
    }
    if (upload) {
      assert.deepEqual(body, playBundle);
      assert.equal(new URL(url).search, "?uploadType=media");
      assert.equal(headers["Content-Type"], "application/octet-stream");
      return Response.json({ versionCode: code });
    }
    if (!rejected && message && (failCommit ? path.endsWith(":commit") : method === "PUT")) {
      rejected = true;
      return Response.json({ error: { message } }, { status: 400 });
    }
    return Response.json({});
  };
  return {
    folder,
    aab,
    calls,
    logs,
    run: (options = {}) =>
      publishGooglePlay({
        version,
        versionCode: 10,
        aab,
        fallbackDraft: true,
        fetchImpl,
        log: (line) => logs.push(line),
        env: { GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64: base64(JSON.stringify(account)) },
        ...options,
      }),
  };
}

test("Google Play は内部テスト済みの同一 AAB を再送せず製品版に昇格する", async (t) => {
  const { run, calls } = playMock(t, {
    bundles: [
      { versionCode: 8, sha256: "0".repeat(64) },
      { versionCode: 10, sha256: playSha256 },
    ],
    message: null,
  });
  await run({ versionCode: "10" });
  const path = "/androidpublisher/v3/applications/com.tamat.anyprojects.mobile/edits";
  assert.deepEqual(
    calls.map((c) => c.route),
    [
      "POST " + path,
      "GET " + path + "/edit/bundles",
      "PUT " + path + "/edit/tracks/production",
      "POST " + path + "/edit:commit",
    ],
  );
  assert.deepEqual(calls[2].data.releases[0].versionCodes, ["10"]);
  assert.equal(calls[2].data.releases[0].status, "completed");
});

test("Google Play は同じ版番号の SHA-256 が不一致または不明なら一覧取得後に停止する", async (t) => {
  for (const sha256 of ["0".repeat(64), undefined]) {
    const { run, calls } = playMock(t, { bundles: [{ versionCode: 10, sha256 }], message: null });
    await assert.rejects(run(), /SHA-256/);
    assert.equal(calls.length, 2);
    assert.match(calls[1].route, /^GET .*\/edit\/bundles$/);
  }
});

test("Google Play は draft 要求時のみ状態を変えて再試行し、編集を確定する", async (t) => {
  const { run, calls, logs } = playMock(t, { bundles: [{ versionCode: 8, sha256: playSha256 }] });
  await run();
  const path = "/androidpublisher/v3/applications/com.tamat.anyprojects.mobile/edits";
  assert.deepEqual(
    calls.map((c) => c.route),
    [
      "POST " + path,
      "GET " + path + "/edit/bundles",
      "POST /upload" + path + "/edit/bundles",
      "PUT " + path + "/edit/tracks/production",
      "PUT " + path + "/edit/tracks/production",
      "POST " + path + "/edit:commit",
    ],
  );
  for (const [index, status] of [
    [3, "completed"],
    [4, "draft"],
  ]) {
    assert.deepEqual(calls[index].data, {
      track: "production",
      releases: [
        {
          name: version,
          status,
          versionCodes: ["10"],
          releaseNotes: [
            { language: "ja-JP", text: notes["ja-JP"] },
            { language: "en-US", text: notes["en-US"] },
          ],
        },
      ],
    });
  }
  assert.ok(logs.some((line) => line.includes("draft")));
});

test("Google Play の確定で draft を要求されたら同じ編集でトラック更新と確定をやり直す", async (t) => {
  const { run, calls, logs } = playMock(t, {
    failCommit: true,
    message: "Only releases with status draft may be created on draft app",
  });
  await run();
  const path = "/androidpublisher/v3/applications/com.tamat.anyprojects.mobile/edits";
  assert.deepEqual(
    calls.map((c) => c.route),
    [
      "POST " + path,
      "GET " + path + "/edit/bundles",
      "POST /upload" + path + "/edit/bundles",
      "PUT " + path + "/edit/tracks/production",
      "POST " + path + "/edit:commit",
      "PUT " + path + "/edit/tracks/production",
      "POST " + path + "/edit:commit",
    ],
  );
  const release = calls[3].data.releases[0];
  assert.equal(release.status, "completed");
  assert.deepEqual(calls[5].data.releases, [{ ...release, status: "draft" }]);
  assert.equal(logs.filter((line) => line.includes("draft")).length, 1);
});

test("Google Play の確定時も draft 指定済み・再試行無効・別エラーでは再試行しない", async (t) => {
  for (const [options, message] of [
    [{ status: "draft" }, "Only draft releases are allowed."],
    [{ fallbackDraft: false }, "Only draft releases are allowed."],
    [{}, "Invalid track"],
  ]) {
    const { run, calls } = playMock(t, { failCommit: true, message });
    await assert.rejects(run(options), /400/);
    assert.equal(calls.length, 5);
  }
});

test("Google Play は生 JSON とファイルも受理し、別エラーや版不一致で確定しない", async (t) => {
  const raw = JSON.stringify(account);
  const plain = playMock(t, { code: 9 });
  await assert.rejects(
    plain.run({ env: { GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64: raw } }),
    /versionCode/,
  );
  assert.equal(plain.calls.length, 3);
  const file = playMock(t, { message: "invalid track Bearer ephemeral" });
  const serviceAccountFile = join(file.folder, "test.json");
  writeFileSync(serviceAccountFile, raw, { mode: 0o600 });
  await assert.rejects(
    file.run({ env: {}, serviceAccountFile }),
    (e) => e.message.includes("400") && !e.message.includes("ephemeral"),
  );
  assert.equal(file.calls.length, 4);
  const strict = playMock(t);
  await assert.rejects(strict.run({ fallbackDraft: false }), /400/);
  assert.equal(strict.calls.length, 4);
});

test("未署名・不正な AAB や不正な JSON は認証前に拒否する", async (t) => {
  const { folder, run } = playMock(t);
  let attempts = 0;
  const fetchImpl = async () => {
    attempts++;
    throw new Error();
  };
  await assert.rejects(
    run({ fetchImpl, env: { GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64: '{"private-value"' } }),
    (e) => !e.message.includes("private-value"),
  );
  await assert.rejects(run({ fetchImpl, aab: join(folder, "missing.aab") }), /読み込めません/);
  for (const name of ["bad.aab", "app-unsigned.aab"]) {
    const aab = join(folder, name);
    writeFileSync(aab, "bad");
    await assert.rejects(run({ fetchImpl, aab }), name === "bad.aab" ? /ZIP/ : /署名済み/);
  }
  assert.equal(attempts, 0);
});
