import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildSequenceIv,
  computeSpkiFingerprintBase64Url,
  computeSpkiFingerprintHex,
  deriveSessionKeys,
  E2EE_PROTOCOL_ID,
  E2eeBoxChannel,
  E2eeCryptoError,
  encodeHandshakeTranscript,
  generateEphemeralEcdhKeyPair,
  generateRouteHintKeyHex,
  loadOrCreateHostIdentity,
  openBox,
  openRouteHint,
  sealBox,
  sealRouteHint,
  signTranscript,
  toHostPublicIdentity,
  verifyTranscript,
} from "../src/remote/e2ee-crypto.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "anyprojects-e2ee-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

/** Independent WebCrypto client helper using only `globalThis.crypto.subtle`. */
function webCryptoEncodeTranscript(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) {
    total += 4 + p.byteLength;
  }
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const p of parts) {
    view.setUint32(offset, p.byteLength, false);
    offset += 4;
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const buf = Buffer.from(value, "base64url");
  return new Uint8Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function webCryptoBuildSequenceIv(seq: number): Uint8Array<ArrayBuffer> {
  const iv = new Uint8Array(12);
  const view = new DataView(iv.buffer);
  view.setBigUint64(4, BigInt(seq), false);
  return iv;
}

describe("HostIdentity persistence", () => {
  it("creates host-identity.json atomically with 0o600 mode and reloads identically", async () => {
    const dir = await makeTempDir();
    const first = await loadOrCreateHostIdentity(dir, { now: () => 1_700_000_000_000 });
    expect(first.version).toBe(1);
    expect(first.hostId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(first.hostKeyFingerprint).toBe(computeSpkiFingerprintHex(first.hostPublicKeyBase64Url));
    expect(first.hostKeyFingerprintBase64Url).toBe(
      computeSpkiFingerprintBase64Url(first.hostPublicKeyBase64Url),
    );

    const fileStat = await stat(join(dir, "host-identity.json"));
    expect(fileStat.mode & 0o777).toBe(0o600);

    const pub = toHostPublicIdentity(first);
    expect(pub).toEqual({
      hostId: first.hostId,
      hostPublicKeyBase64Url: first.hostPublicKeyBase64Url,
      hostKeyFingerprint: first.hostKeyFingerprint,
      hostKeyFingerprintBase64Url: first.hostKeyFingerprintBase64Url,
    });
    expect("hostPrivateKeyPkcs8Base64Url" in pub).toBe(false);

    const second = await loadOrCreateHostIdentity(dir);
    expect(second).toEqual(first);
  });

  it("coalesces concurrent initial loads onto a single identity", async () => {
    const dir = await makeTempDir();
    const [a, b, c] = await Promise.all([
      loadOrCreateHostIdentity(dir),
      loadOrCreateHostIdentity(dir),
      loadOrCreateHostIdentity(dir),
    ]);
    expect(a).toEqual(b);
    expect(b).toEqual(c);
  });

  it("rejects tampered fingerprint or mismatched public/private key on load", async () => {
    const dir = await makeTempDir();
    const valid = await loadOrCreateHostIdentity(dir);

    await writeFile(
      join(dir, "host-identity.json"),
      JSON.stringify({ ...valid, hostKeyFingerprint: "0".repeat(64) }),
      "utf8",
    );
    await expect(loadOrCreateHostIdentity(dir)).rejects.toThrow(/fingerprint/);

    const other = await loadOrCreateHostIdentity(await makeTempDir());
    await writeFile(
      join(dir, "host-identity.json"),
      JSON.stringify({
        ...valid,
        hostPublicKeyBase64Url: other.hostPublicKeyBase64Url,
        hostKeyFingerprint: other.hostKeyFingerprint,
      }),
      "utf8",
    );
    await expect(loadOrCreateHostIdentity(dir)).rejects.toThrow(/does not match/);

    // Reject non-P-256 curve (e.g. P-384) even when public/private/fingerprint match
    const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
    const p384PubB64 = p384.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
    const p384PrivB64 = p384.privateKey
      .export({ format: "der", type: "pkcs8" })
      .toString("base64url");
    await writeFile(
      join(dir, "host-identity.json"),
      JSON.stringify({
        ...valid,
        hostPublicKeyBase64Url: p384PubB64,
        hostPrivateKeyPkcs8Base64Url: p384PrivB64,
        hostKeyFingerprint: computeSpkiFingerprintHex(p384PubB64),
      }),
      "utf8",
    );
    await expect(loadOrCreateHostIdentity(dir)).rejects.toThrow(/P-256/);
  });
});

describe("Cross-runtime interoperability: node:crypto <-> globalThis.crypto.subtle", () => {
  it("completes full P-256 ECDSA + ECDH + HKDF + AES-GCM handshake & bidirectional boxes", async () => {
    const subtle = globalThis.crypto.subtle;
    const dir = await makeTempDir();
    const identity = await loadOrCreateHostIdentity(dir);

    // 1. WebCrypto imports host SPKI public key and verifies fingerprint
    const hostSpkiBytes = fromBase64Url(identity.hostPublicKeyBase64Url);
    const spkiDigest = new Uint8Array(await subtle.digest("SHA-256", hostSpkiBytes));
    expect(Buffer.from(spkiDigest).toString("hex")).toBe(identity.hostKeyFingerprint);
    expect(toBase64Url(spkiDigest)).toBe(identity.hostKeyFingerprintBase64Url);

    const webHostVerifyKey = await subtle.importKey(
      "spki",
      hostSpkiBytes,
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["verify"],
    );

    // 2. WebCrypto client generates ephemeral ECDH P-256 keypair and nonce
    const clientEcdhPair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ]);
    const clientEphRaw = new Uint8Array(await subtle.exportKey("raw", clientEcdhPair.publicKey));
    const clientEphSpki = new Uint8Array(await subtle.exportKey("spki", clientEcdhPair.publicKey));
    const clientNonce = globalThis.crypto.getRandomValues(new Uint8Array(32));

    // 3. Node server generates ephemeral ECDH P-256 keypair and nonce, signs transcript
    const serverEcdh = generateEphemeralEcdhKeyPair();
    const serverNonce = globalThis.crypto.getRandomValues(new Uint8Array(32));

    const transcriptInput = {
      protocol: E2EE_PROTOCOL_ID,
      clientNonce,
      serverNonce,
      clientEphPubKey: clientEphRaw,
      serverEphPubKey: serverEcdh.publicKeyRaw,
    };
    const nodeTranscript = encodeHandshakeTranscript(transcriptInput);
    const webTranscript = webCryptoEncodeTranscript([
      new TextEncoder().encode("ap-e2ee-v1"),
      clientNonce,
      serverNonce,
      clientEphRaw,
      serverEcdh.publicKeyRaw,
    ]);
    expect(Buffer.from(webTranscript).equals(nodeTranscript)).toBe(true);

    const signature = signTranscript(identity.hostPrivateKeyPkcs8Base64Url, transcriptInput);
    expect(signature.length).toBe(64); // IEEE P1363 raw r||s

    // 4. WebCrypto verifies server signature directly (no DER conversion needed)
    const sigCopy = new Uint8Array(signature);
    const transcriptCopy = new Uint8Array(webTranscript);
    const verifiedByWebCrypto = await subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      webHostVerifyKey,
      sigCopy,
      transcriptCopy,
    );
    expect(verifiedByWebCrypto).toBe(true);
    expect(verifyTranscript(identity.hostPublicKeyBase64Url, transcriptInput, signature)).toBe(
      true,
    );

    // Tampered transcript fails WebCrypto and node:crypto verification
    const tamperedTranscript = new Uint8Array(webTranscript);
    const lastIdx = tamperedTranscript.length - 1;
    tamperedTranscript[lastIdx] = (tamperedTranscript[lastIdx] ?? 0) ^ 0x01;
    expect(
      await subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        webHostVerifyKey,
        sigCopy,
        tamperedTranscript,
      ),
    ).toBe(false);
    expect(verifyTranscript(identity.hostPublicKeyBase64Url, tamperedTranscript, signature)).toBe(
      false,
    );

    // 5. ECDH shared secret matches across runtimes (both raw and SPKI client pubkey accepted)
    const serverSharedFromRaw = serverEcdh.computeSharedSecret(toBase64Url(clientEphRaw));
    const serverSharedFromSpki = serverEcdh.computeSharedSecret(clientEphSpki);
    expect(serverSharedFromRaw.equals(serverSharedFromSpki)).toBe(true);

    const webServerEphPub = await subtle.importKey(
      "raw",
      fromBase64Url(serverEcdh.publicKeyBase64Url),
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
    const webSharedBits = new Uint8Array(
      await subtle.deriveBits(
        { name: "ECDH", public: webServerEphPub },
        clientEcdhPair.privateKey,
        256,
      ),
    );
    expect(Buffer.from(webSharedBits).equals(serverSharedFromRaw)).toBe(true);

    // 6. HKDF directional keys + routeHintKey match across runtimes
    const serverKeys = deriveSessionKeys(serverSharedFromRaw, nodeTranscript);
    const webHkdfSalt = await subtle.digest("SHA-256", transcriptCopy);
    const webBaseKey = await subtle.importKey("raw", webSharedBits, "HKDF", false, ["deriveBits"]);

    const webC2sRaw = new Uint8Array(
      await subtle.deriveBits(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: webHkdfSalt,
          info: new TextEncoder().encode("ap-e2ee-v1:c2s"),
        },
        webBaseKey,
        256,
      ),
    );
    const webS2cRaw = new Uint8Array(
      await subtle.deriveBits(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: webHkdfSalt,
          info: new TextEncoder().encode("ap-e2ee-v1:s2c"),
        },
        webBaseKey,
        256,
      ),
    );
    const webRouteHintRaw = new Uint8Array(
      await subtle.deriveBits(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: webHkdfSalt,
          info: new TextEncoder().encode("ap-e2ee-v1:route-hint"),
        },
        webBaseKey,
        256,
      ),
    );

    expect(Buffer.from(webC2sRaw).equals(serverKeys.c2sKey)).toBe(true);
    expect(Buffer.from(webS2cRaw).equals(serverKeys.s2cKey)).toBe(true);
    expect(Buffer.from(webRouteHintRaw).equals(serverKeys.routeHintKey)).toBe(true);
    expect(serverKeys.c2sKey.equals(serverKeys.s2cKey)).toBe(false);

    // 7. Server seals box with s2cKey -> WebCrypto decrypts directly
    const webS2cKey = await subtle.importKey("raw", webS2cRaw, "AES-GCM", false, ["decrypt"]);
    const webC2sKey = await subtle.importKey("raw", webC2sRaw, "AES-GCM", false, ["encrypt"]);
    const aadBytes = new TextEncoder().encode("frame:snapshot:v1");

    const serverBox = sealBox({
      key: serverKeys.s2cKey,
      seq: 0,
      plaintext: JSON.stringify({ t: "snapshot", ok: true }),
      aad: aadBytes,
    });
    const decryptedByWeb = await subtle.decrypt(
      {
        name: "AES-GCM",
        iv: fromBase64Url(serverBox.iv),
        additionalData: aadBytes,
      },
      webS2cKey,
      fromBase64Url(serverBox.ct),
    );
    expect(JSON.parse(new TextDecoder().decode(decryptedByWeb))).toEqual({
      t: "snapshot",
      ok: true,
    });

    // 8. WebCrypto encrypts box with c2sKey -> Server openBox decrypts directly
    const clientIv = webCryptoBuildSequenceIv(0);
    const clientPlaintext = new TextEncoder().encode('{"t":"command","type":"ResolvePermission"}');
    const clientCt = new Uint8Array(
      await subtle.encrypt(
        {
          name: "AES-GCM",
          iv: clientIv,
          additionalData: aadBytes,
        },
        webC2sKey,
        clientPlaintext,
      ),
    );
    const openedByServer = openBox({
      key: serverKeys.c2sKey,
      box: { seq: 0, iv: toBase64Url(clientIv), ct: toBase64Url(clientCt) },
      expectedMinSeq: 0,
      aad: aadBytes,
    });
    expect(openedByServer.plaintext.toString("utf8")).toBe(
      '{"t":"command","type":"ResolvePermission"}',
    );
    expect(openedByServer.nextExpectedSeq).toBe(1n);
  });

  it("interoperates on EncryptedRouteHintEnvelope with WebCrypto AES-GCM", async () => {
    const subtle = globalThis.crypto.subtle;
    const routeHintKeyHex = generateRouteHintKeyHex();
    const payload = {
      hostId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      routes: [
        { kind: "tailscale", wsUrl: "wss://mac.tail1234.ts.net/ws", label: "Tailscale" },
        { kind: "cloudflared", wsUrl: "wss://quick-fox.trycloudflare.com/ws", label: "Tunnel" },
      ],
    };

    const envelope = sealRouteHint(routeHintKeyHex, payload);
    expect(openRouteHint<typeof payload>(routeHintKeyHex, envelope)).toEqual(payload);

    // WebCrypto decrypts the Node-sealed route hint
    const keyBytes = Uint8Array.from(Buffer.from(routeHintKeyHex, "hex"));
    const webKey = await subtle.importKey("raw", keyBytes, "AES-GCM", false, [
      "encrypt",
      "decrypt",
    ]);
    const aad = new TextEncoder().encode("ap-e2ee-v1:route-hint");
    const decrypted = await subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64Url(envelope.iv), additionalData: aad },
      webKey,
      fromBase64Url(envelope.ct),
    );
    expect(JSON.parse(new TextDecoder().decode(decrypted))).toEqual(payload);

    // WebCrypto seals a route hint -> Node openRouteHint decrypts it
    const webIv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const webCt = new Uint8Array(
      await subtle.encrypt(
        { name: "AES-GCM", iv: webIv, additionalData: aad },
        webKey,
        new TextEncoder().encode(JSON.stringify(payload)),
      ),
    );
    expect(
      openRouteHint<typeof payload>(routeHintKeyHex, {
        v: 1,
        iv: toBase64Url(webIv),
        ct: toBase64Url(webCt),
      }),
    ).toEqual(payload);
  });
});

describe("Box replay protection, tampering, and edge cases", () => {
  it("rejects replayed seqs, tampered AAD, tampered ciphertext, and mismatched IV/seq", () => {
    const key = Buffer.alloc(32, 0x42);
    const channelSender = new E2eeBoxChannel({ sendKey: key, recvKey: key });
    const channelReceiver = new E2eeBoxChannel({ sendKey: key, recvKey: key });

    const box0 = channelSender.seal("msg-0", "aad-0");
    const box1 = channelSender.seal("msg-1", "aad-1");

    expect(channelReceiver.open(box0, "aad-0").toString("utf8")).toBe("msg-0");
    expect(channelReceiver.getExpectedRecvSeq()).toBe(1n);

    // Replay of seq 0 must be rejected
    expect(() => channelReceiver.open(box0, "aad-0")).toThrowError(E2eeCryptoError);
    try {
      channelReceiver.open(box0, "aad-0");
    } catch (err) {
      expect((err as E2eeCryptoError).code).toBe("REPLAY_DETECTED");
    }

    // Wrong AAD must fail without advancing expectedRecvSeq
    expect(() => channelReceiver.open(box1, "wrong-aad")).toThrow(/authentication failed/);
    expect(channelReceiver.getExpectedRecvSeq()).toBe(1n);

    // Tampered ciphertext must fail
    const ctBuf = Buffer.from(box1.ct, "base64url");
    ctBuf[0] = (ctBuf[0] ?? 0) ^ 0xff;
    expect(() =>
      channelReceiver.open({ ...box1, ct: ctBuf.toString("base64url") }, "aad-1"),
    ).toThrow(/authentication failed/);

    // Tampered seq (mismatched with IV) must fail
    expect(() => channelReceiver.open({ ...box1, seq: 2 }, "aad-1")).toThrow(/IV does not match/);

    // Valid box1 still opens cleanly
    expect(channelReceiver.open(box1, "aad-1").toString("utf8")).toBe("msg-1");
    expect(channelReceiver.getExpectedRecvSeq()).toBe(2n);
  });

  it("supports requireExactSeq and 64-bit sequence numbers beyond 2^32", () => {
    const key = Buffer.alloc(32, 0x11);
    const largeSeq = 0x1_0000_0005; // > 2^32
    const iv = buildSequenceIv(largeSeq);
    expect(iv.readBigUInt64BE(4)).toBe(BigInt(largeSeq));

    const box = sealBox({ key, seq: largeSeq, plaintext: "hi" });
    expect(() =>
      openBox({
        key,
        box,
        expectedMinSeq: largeSeq - 1,
        requireExactSeq: true,
      }),
    ).toThrow(/REPLAY_DETECTED|expected exactly/);

    const opened = openBox({
      key,
      box,
      expectedMinSeq: largeSeq,
      requireExactSeq: true,
    });
    expect(opened.plaintext.toString("utf8")).toBe("hi");
    expect(opened.nextExpectedSeq).toBe(BigInt(largeSeq) + 1n);
  });

  it("rejects wrong routeHintKey or tampered route hint envelope", () => {
    const key1 = generateRouteHintKeyHex();
    const key2 = generateRouteHintKeyHex();
    const env = sealRouteHint(key1, { routes: ["a"] });

    expect(() => openRouteHint(key2, env)).toThrow(/authentication failed/);
    expect(() => openRouteHint("not-hex", env)).toThrow(/64 hex/);
    expect(() => openRouteHint(key1, { ...env, v: 2 as 1 })).toThrow(/Unsupported/);
  });
});
