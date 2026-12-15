import { describe, expect, it, vi } from "vitest";
import {
  buildSequenceIv,
  bytesToHex,
  createE2eeSocketFactory,
  deriveE2eeSessionKeys,
  E2eeTransportError,
  E2eeWebCryptoBoxChannel,
  encodeBase64Url,
  encodeHandshakeTranscript,
  generateDeviceSigningKeyPair,
  openRouteHint,
} from "../src/e2ee-transport.js";
import {
  createMockE2eeServerSocketFactory,
  createTestHostIdentity,
  sealRouteHintWithWebCrypto,
} from "./server-crypto-helper.js";

describe("e2ee-transport", () => {
  it("generates a non-extractable P-256 device signing keypair and completes pair + resume handshake", async () => {
    const identity = await createTestHostIdentity();
    const device = await generateDeviceSigningKeyPair();
    expect(device.keyPair.privateKey.extractable).toBe(false);
    expect(device.keyPair.publicKey.extractable).toBe(true);
    expect(device.publicKeyFingerprintHex).toMatch(/^[0-9a-f]{64}$/);

    const serverMessages: string[] = [];
    const server = createMockE2eeServerSocketFactory(identity, {
      expectedTicketId: "tkt_1",
      expectedTicketSecret: "sec_1",
      onAppMessage: async (plaintext, sendEncrypted) => {
        serverMessages.push(plaintext);
        await sendEncrypted(JSON.stringify({ t: "pong", echo: JSON.parse(plaintext) }));
      },
    });

    let authOkCount = 0;
    let assignedDeviceId = "";
    const clientFactory = createE2eeSocketFactory({
      createRawSocket: server.createRawSocket,
      getSessionTarget: () =>
        assignedDeviceId === ""
          ? {
              hostId: identity.hostId,
              pinnedHostPubKey: identity.hostPubKey,
              auth: {
                kind: "pair",
                ticketId: "tkt_1",
                ticketSecret: "sec_1",
                deviceName: "iPhone 16",
                devicePubKey: device.publicKeySpkiBase64Url,
                platform: "ios",
              },
            }
          : {
              hostId: identity.hostId,
              pinnedHostPubKey: identity.hostPubKey,
              auth: {
                kind: "resume",
                deviceId: assignedDeviceId,
                devicePrivateKey: device.keyPair.privateKey,
              },
            },
      onAuthOk: (ok) => {
        authOkCount += 1;
        assignedDeviceId = ok.deviceId;
      },
    });

    // 1. Pair handshake
    const pairSocket = clientFactory("wss://mac.tail1234.ts.net/ws");
    const pairReceived: string[] = [];
    let pairOpenedBeforeAuthOk = false;
    pairSocket.onopen = () => {
      if (authOkCount === 0) {
        pairOpenedBeforeAuthOk = true;
      }
      pairSocket.send(JSON.stringify({ t: "ping", n: 1 }));
    };
    pairSocket.onmessage = (ev: MessageEvent) => {
      pairReceived.push(String(ev.data));
    };

    await vi.waitFor(() => {
      expect(pairReceived).toEqual(['{"t":"pong","echo":{"t":"ping","n":1}}']);
    });
    expect(pairOpenedBeforeAuthOk).toBe(false);
    expect(authOkCount).toBe(1);
    expect(assignedDeviceId).toBe("dev_test_01");
    expect(pairSocket.readyState).toBe(1);
    expect(serverMessages).toEqual(['{"t":"ping","n":1}']);
    expect(server.sessions[0]?.getRecordedAuthModes()).toEqual(["e2ee.auth.pair"]);

    // 2. Resume handshake with non-extractable device private key
    pairSocket.close(1000, "done");
    const resumeSocket = clientFactory("ws://192.168.1.50:39810/ws");
    const resumeReceived: string[] = [];
    resumeSocket.onopen = () => {
      resumeSocket.send(JSON.stringify({ t: "ping", n: 2 }));
    };
    resumeSocket.onmessage = (ev: MessageEvent) => {
      resumeReceived.push(String(ev.data));
    };

    await vi.waitFor(() => {
      expect(resumeReceived).toEqual(['{"t":"pong","echo":{"t":"ping","n":2}}']);
    });
    expect(authOkCount).toBe(2);
    expect(serverMessages).toEqual(['{"t":"ping","n":1}', '{"t":"ping","n":2}']);
    expect(server.sessions[1]?.getRecordedAuthModes()).toEqual(["e2ee.auth.resume"]);
  });

  it("rejects MITM serverHello with mismatched hostPubKey or invalid signature before onopen", async () => {
    const realIdentity = await createTestHostIdentity("host-real");
    const attackerIdentity = await createTestHostIdentity("host-real");
    const device = await generateDeviceSigningKeyPair();

    // Case 1: Attacker substitutes its own hostPubKey
    const mitmServer = createMockE2eeServerSocketFactory(attackerIdentity);
    const errors: Error[] = [];
    const factory = createE2eeSocketFactory({
      createRawSocket: mitmServer.createRawSocket,
      getSessionTarget: () => ({
        hostId: realIdentity.hostId,
        pinnedHostPubKey: realIdentity.hostPubKey,
        auth: {
          kind: "pair",
          ticketId: "t1",
          ticketSecret: "s1",
          deviceName: "iPhone",
          devicePubKey: device.publicKeySpkiBase64Url,
        },
      }),
      onHandshakeError: (err) => errors.push(err),
    });

    const onOpenSpy = vi.fn();
    const onCloseSpy = vi.fn();
    const sock = factory("wss://evil.example/ws");
    sock.onopen = onOpenSpy;
    sock.onclose = onCloseSpy;

    await vi.waitFor(() => {
      expect(onCloseSpy).toHaveBeenCalled();
    });
    expect(onOpenSpy).not.toHaveBeenCalled();
    expect(errors[0]).toBeInstanceOf(E2eeTransportError);
    expect((errors[0] as E2eeTransportError).code).toBe("HOST_KEY_MISMATCH");

    // Case 2: Attacker echoes real hostPubKey but signs with attacker key
    const forgedSigServer = createMockE2eeServerSocketFactory(attackerIdentity, {
      overrideServerHello: (hello) => ({
        ...hello,
        hostPubKey: realIdentity.hostPubKey,
      }),
    });
    const forgedErrors: Error[] = [];
    const forgedFactory = createE2eeSocketFactory({
      createRawSocket: forgedSigServer.createRawSocket,
      getSessionTarget: () => ({
        hostId: realIdentity.hostId,
        pinnedHostPubKey: realIdentity.hostPubKey,
        auth: {
          kind: "pair",
          ticketId: "t1",
          ticketSecret: "s1",
          deviceName: "iPhone",
          devicePubKey: device.publicKeySpkiBase64Url,
        },
      }),
      onHandshakeError: (err) => forgedErrors.push(err),
    });

    const forgedOpen = vi.fn();
    const forgedClose = vi.fn();
    const forgedSock = forgedFactory("wss://evil.example/ws");
    forgedSock.onopen = forgedOpen;
    forgedSock.onclose = forgedClose;

    await vi.waitFor(() => {
      expect(forgedClose).toHaveBeenCalled();
    });
    expect(forgedOpen).not.toHaveBeenCalled();
    expect((forgedErrors[0] as E2eeTransportError).code).toBe("SIGNATURE_INVALID");
  });

  it("rejects replayed seq frames and mismatched IVs during active session and in BoxChannel", async () => {
    const transcript = encodeHandshakeTranscript({
      clientNonce: new Uint8Array(32).fill(1),
      serverNonce: new Uint8Array(32).fill(2),
      clientEphPubKey: new Uint8Array(65).fill(4),
      serverEphPubKey: new Uint8Array(65).fill(4),
    });
    const sharedSecret = new Uint8Array(32).fill(7);
    const keys = await deriveE2eeSessionKeys(sharedSecret, transcript);

    // Build symmetric AES-GCM keys directly to test box replay
    const rawKeyBytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
    const encKey = await globalThis.crypto.subtle.importKey("raw", rawKeyBytes, "AES-GCM", false, [
      "encrypt",
    ]);
    const decKey = await globalThis.crypto.subtle.importKey("raw", rawKeyBytes, "AES-GCM", false, [
      "decrypt",
    ]);
    const sender = new E2eeWebCryptoBoxChannel({ sendKey: encKey, recvKey: decKey });
    const receiver = new E2eeWebCryptoBoxChannel({ sendKey: encKey, recvKey: decKey });

    const box0 = await sender.sealText("hello-0");
    const box1 = await sender.sealText("hello-1");
    expect(await receiver.openText(box0)).toBe("hello-0");
    expect(receiver.getExpectedRecvSeq()).toBe(1n);

    // Replay seq 0
    await expect(receiver.openText(box0)).rejects.toMatchObject({ code: "REPLAY_DETECTED" });
    // Mismatched IV vs seq
    await expect(
      receiver.openText({
        ...box1,
        iv: encodeBase64Url(buildSequenceIv(99)),
      }),
    ).rejects.toMatchObject({ code: "IV_MISMATCH" });
    // Out-of-order skipped seq
    const box2 = await sender.sealText("hello-2");
    await expect(receiver.openText(box2)).rejects.toMatchObject({ code: "REPLAY_DETECTED" });

    // Valid box1 succeeds
    expect(await receiver.openText(box1)).toBe("hello-1");
    expect(keys.routeHintKeyHex).toMatch(/^[0-9a-f]{64}$/);

    // End-to-end socket replay injection test
    const identity = await createTestHostIdentity();
    const device = await generateDeviceSigningKeyPair();
    const server = createMockE2eeServerSocketFactory(identity, {
      onAppMessage: async (_msg, sendEncrypted, rawSend) => {
        await sendEncrypted(JSON.stringify({ t: "first" }));
        // Inject duplicate seq=1 frame (replay)
        const bogusIv = encodeBase64Url(buildSequenceIv(1));
        rawSend(JSON.stringify({ t: "e2ee.box", seq: 1, iv: bogusIv, ct: "AAAA" }));
      },
    });
    const replayErrors: Error[] = [];
    const clientFactory = createE2eeSocketFactory({
      createRawSocket: server.createRawSocket,
      getSessionTarget: () => ({
        hostId: identity.hostId,
        pinnedHostPubKey: identity.hostPubKey,
        auth: {
          kind: "pair",
          ticketId: "t1",
          ticketSecret: "s1",
          deviceName: "iPhone",
          devicePubKey: device.publicKeySpkiBase64Url,
        },
      }),
      onHandshakeError: (err) => replayErrors.push(err),
    });

    const appFrames: string[] = [];
    const closeSpy = vi.fn();
    const sock = clientFactory("wss://mac.tail1234.ts.net/ws");
    sock.onopen = () => sock.send("trigger");
    sock.onmessage = (ev: MessageEvent) => appFrames.push(String(ev.data));
    sock.onclose = closeSpy;

    await vi.waitFor(() => {
      expect(closeSpy).toHaveBeenCalled();
    });
    expect(appFrames).toEqual(['{"t":"first"}']);
    expect((replayErrors[0] as E2eeTransportError).code).toBe("REPLAY_DETECTED");
  });

  it("decrypts EncryptedRouteHintEnvelope with routeHintKeyHex and rejects wrong keys", async () => {
    const keyHex = bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
    const wrongKeyHex = bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
    const routes = [
      { kind: "tailscale", wsUrl: "wss://mac.tailnet.ts.net/ws", label: "Tailscale" },
      { kind: "cloudflared", wsUrl: "wss://tunnel.trycloudflare.com/ws", label: "Cloudflare" },
    ];
    const envelope = await sealRouteHintWithWebCrypto(keyHex, "host-1", routes);

    const opened = await openRouteHint<typeof routes>(keyHex, envelope);
    expect(opened).toEqual(routes);

    await expect(openRouteHint(wrongKeyHex, envelope)).rejects.toMatchObject({
      code: "DECRYPTION_FAILED",
    });
  });

  it("aborts stalled handshakes with HANDSHAKE_TIMEOUT", async () => {
    const device = await generateDeviceSigningKeyPair();
    const errors: Error[] = [];
    const factory = createE2eeSocketFactory({
      handshakeTimeoutMs: 25,
      createRawSocket: () => ({
        readyState: 0,
        onopen: null,
        onclose: null,
        onerror: null,
        onmessage: null,
        send() {},
        close() {},
      }),
      getSessionTarget: () => ({
        hostId: "host-timeout",
        pinnedHostPubKey: "pub",
        auth: {
          kind: "pair",
          ticketId: "t1",
          ticketSecret: "s1",
          deviceName: "iPhone",
          devicePubKey: device.publicKeySpkiBase64Url,
        },
      }),
      onHandshakeError: (err) => errors.push(err),
    });

    const closeSpy = vi.fn();
    const sock = factory("wss://mac.ts.net/ws");
    sock.onclose = closeSpy;

    await vi.waitFor(() => {
      expect(closeSpy).toHaveBeenCalled();
    });
    expect(errors[0]).toBeInstanceOf(E2eeTransportError);
    expect((errors[0] as E2eeTransportError).code).toBe("HANDSHAKE_TIMEOUT");
  });
});
