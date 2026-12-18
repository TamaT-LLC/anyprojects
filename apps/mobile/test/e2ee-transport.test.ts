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
  type WebSocketLike,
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

    // End-to-end socket replay injection test using an actual captured server wire frame
    const identity = await createTestHostIdentity();
    const device = await generateDeviceSigningKeyPair();
    let capturedWireFrame: string | null = null;
    const server = createMockE2eeServerSocketFactory(identity, {
      onAppMessage: async (_msg, sendEncrypted, rawSend) => {
        await sendEncrypted(JSON.stringify({ t: "first" }));
        const wireFrames = server.sessions[0]?.getSentRawFrames() ?? [];
        capturedWireFrame = wireFrames[wireFrames.length - 1] ?? null;
        if (!capturedWireFrame) {
          throw new Error("Expected captured wire frame");
        }
        // Replay exact seq=1 encrypted wire frame
        rawSend(capturedWireFrame);
      },
    });
    const replayErrors: Error[] = [];
    const onSocketClosed = vi.fn();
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
      onSocketClosed,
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
    expect(capturedWireFrame).not.toBeNull();
    expect(appFrames).toEqual(['{"t":"first"}']);
    expect((replayErrors[0] as E2eeTransportError).code).toBe("REPLAY_DETECTED");
    expect(server.sessions[0]?.getClientCloseCalls()[0]?.code).toBe(4400);
    expect(onSocketClosed).toHaveBeenCalledTimes(1);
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

  it("applies a tighter per-target handshakeTimeoutMs without extending a shorter factory timeout", async () => {
    const device = await generateDeviceSigningKeyPair();
    const makeStalledSocket = () => ({
      readyState: 0,
      onopen: null,
      onclose: null,
      onerror: null,
      onmessage: null,
      send() {},
      close() {},
    });

    const tightErrors: Error[] = [];
    const tightStart = Date.now();
    const tightFactory = createE2eeSocketFactory({
      handshakeTimeoutMs: 5_000,
      createRawSocket: makeStalledSocket,
      getSessionTarget: async () => ({
        hostId: "host-tight",
        pinnedHostPubKey: "pub",
        auth: {
          kind: "pair",
          ticketId: "t1",
          ticketSecret: "s1",
          deviceName: "Android",
          devicePubKey: device.publicKeySpkiBase64Url,
        },
        wsUrlOverride: "ws://192.168.10.123:43121/ws",
        handshakeTimeoutMs: 30,
      }),
      onHandshakeError: (err) => tightErrors.push(err),
    });
    tightFactory("ws://192.168.10.123:43121/ws");
    await vi.waitFor(() => expect(tightErrors).toHaveLength(1));
    expect((tightErrors[0] as E2eeTransportError).code).toBe("HANDSHAKE_TIMEOUT");
    expect(Date.now() - tightStart).toBeLessThan(2_000);

    const floorErrors: Error[] = [];
    const floorStart = Date.now();
    const floorFactory = createE2eeSocketFactory({
      handshakeTimeoutMs: 30,
      createRawSocket: makeStalledSocket,
      getSessionTarget: () => ({
        hostId: "host-floor",
        pinnedHostPubKey: "pub",
        auth: {
          kind: "pair",
          ticketId: "t2",
          ticketSecret: "s2",
          deviceName: "Android",
          devicePubKey: device.publicKeySpkiBase64Url,
        },
        handshakeTimeoutMs: 5_000,
      }),
      onHandshakeError: (err) => floorErrors.push(err),
    });
    floorFactory("ws://192.168.10.123:43121/ws");
    await vi.waitFor(() => expect(floorErrors).toHaveLength(1));
    expect((floorErrors[0] as E2eeTransportError).code).toBe("HANDSHAKE_TIMEOUT");
    expect(Date.now() - floorStart).toBeLessThan(2_000);

    // Restores the factory deadline right after verified serverHello (before sending e2ee.auth.pair)
    // so both a delayed auth.ok response (after single-use ticket redemption) and slow onAuthOk
    // persistence survive past the tight LAN reachability timeout.
    const identity = await createTestHostIdentity("host-persist-after-auth");
    const server = createMockE2eeServerSocketFactory(identity, {
      expectedTicketId: "t-persist",
      expectedTicketSecret: "s-persist",
    });
    const persistErrors: Error[] = [];
    let opened = false;
    const persistFactory = createE2eeSocketFactory({
      handshakeTimeoutMs: 5_000,
      createRawSocket: (url) => {
        const inner = server.createRawSocket(url);
        let inboundCount = 0;
        let clientHandler: ((ev: MessageEvent) => void) | null = null;
        return {
          get readyState() {
            return inner.readyState;
          },
          get onopen() {
            return inner.onopen;
          },
          set onopen(fn) {
            inner.onopen = fn;
          },
          get onclose() {
            return inner.onclose;
          },
          set onclose(fn) {
            inner.onclose = fn;
          },
          get onerror() {
            return inner.onerror;
          },
          set onerror(fn) {
            inner.onerror = fn;
          },
          get onmessage() {
            return clientHandler;
          },
          set onmessage(fn) {
            clientHandler = fn;
            inner.onmessage = fn
              ? (ev) => {
                  inboundCount += 1;
                  if (inboundCount === 2) {
                    setTimeout(() => fn(ev), 120);
                  } else {
                    fn(ev);
                  }
                }
              : null;
          },
          send: (data) => inner.send(data),
          close: (code, reason) => inner.close(code, reason),
        };
      },
      getSessionTarget: () => ({
        hostId: identity.hostId,
        pinnedHostPubKey: identity.hostPubKey,
        auth: {
          kind: "pair",
          ticketId: "t-persist",
          ticketSecret: "s-persist",
          deviceName: "Android",
          devicePubKey: device.publicKeySpkiBase64Url,
        },
        wsUrlOverride: "ws://192.168.10.123:43121/ws",
        handshakeTimeoutMs: 80,
      }),
      onAuthOk: async () => {
        await new Promise((r) => setTimeout(r, 120));
      },
      onHandshakeError: (err) => persistErrors.push(err),
    });
    const persistSock = persistFactory("ws://192.168.10.123:43121/ws");
    persistSock.onopen = () => {
      opened = true;
    };
    await vi.waitFor(() => expect(opened).toBe(true));
    expect(persistErrors).toEqual([]);
    persistSock.close();
  });

  it("ignores unauthenticated 4403 close before verified serverHello and supports async getSessionTarget + single-fire onSocketClosed", async () => {
    const identity = await createTestHostIdentity("host_auth_gate");
    const device = await generateDeviceSigningKeyPair();

    // Case 1: unauthenticated raw server closes with 4403 before serverHello
    const revokedSpy = vi.fn();
    const unauthFactory = createE2eeSocketFactory({
      createRawSocket: () => {
        const raw = {
          readyState: 0,
          onopen: null as ((ev: Event) => void) | null,
          onclose: null as ((ev: CloseEvent) => void) | null,
          onerror: null as ((ev: Event) => void) | null,
          onmessage: null as ((ev: MessageEvent) => void) | null,
          send() {},
          close() {},
        };
        queueMicrotask(() => {
          raw.readyState = 3;
          raw.onclose?.({ code: 4403, reason: "spoofed revoke", wasClean: true } as CloseEvent);
        });
        return raw;
      },
      getSessionTarget: async () => ({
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
      onRemoteRevoked: revokedSpy,
    });

    const unauthCloseSpy = vi.fn();
    const unauthSock = unauthFactory("wss://mac.ts.net/ws");
    unauthSock.onclose = unauthCloseSpy;
    await vi.waitFor(() => {
      expect(unauthCloseSpy).toHaveBeenCalledTimes(1);
    });
    expect(revokedSpy).not.toHaveBeenCalled();

    // Case 2: authenticated 4403 fires onRemoteRevoked once and fires onSocketClosed once across close()
    const server = createMockE2eeServerSocketFactory(identity, {
      expectedTicketId: "tkt_ok",
      expectedTicketSecret: "sec_ok",
    });
    const closedEvents: number[] = [];
    const authRevokedSpy = vi.fn();
    const authFactory = createE2eeSocketFactory({
      createRawSocket: server.createRawSocket,
      getSessionTarget: async () => ({
        hostId: identity.hostId,
        pinnedHostPubKey: identity.hostPubKey,
        auth: {
          kind: "pair",
          ticketId: "tkt_ok",
          ticketSecret: "sec_ok",
          deviceName: "iPhone",
          devicePubKey: device.publicKeySpkiBase64Url,
        },
      }),
      onSocketClosed: (_target, socketId) => {
        closedEvents.push(socketId ?? -1);
      },
      onRemoteRevoked: authRevokedSpy,
    });

    const authSock = authFactory("wss://mac.ts.net/ws");
    const openSpy = vi.fn();
    authSock.onopen = openSpy;
    await vi.waitFor(() => {
      expect(openSpy).toHaveBeenCalledTimes(1);
    });
    const longReason = "クライアント終了理由".repeat(10);
    authSock.close(1000, longReason);
    await vi.waitFor(() => {
      expect(closedEvents).toHaveLength(1);
    });
    const firstCloseCall = server.sessions[0]?.getClientCloseCalls()[0];
    expect(firstCloseCall?.code).toBe(1000);
    const closeReason = firstCloseCall?.reason ?? "";
    expect(closeReason.length).toBeGreaterThan(0);
    expect(longReason.startsWith(closeReason)).toBe(true);
    expect(new TextEncoder().encode(closeReason).byteLength).toBe(123);
    expect(closeReason).toBe(`${"クライアント終了理由".repeat(4)}ク`);
    expect(closedEvents[0]).toBeGreaterThan(0);
    expect(authRevokedSpy).not.toHaveBeenCalled();

    // Case 3: raw 4403 close after hostHello WITHOUT authenticated e2ee.revoked preserves credentials
    const raw4403Server = createMockE2eeServerSocketFactory(identity, {
      expectedTicketId: "tkt_raw4403",
      expectedTicketSecret: "sec_raw4403",
    });
    const raw4403Revoked = vi.fn();
    const raw4403Factory = createE2eeSocketFactory({
      createRawSocket: raw4403Server.createRawSocket,
      getSessionTarget: async () => ({
        hostId: identity.hostId,
        pinnedHostPubKey: identity.hostPubKey,
        auth: {
          kind: "pair",
          ticketId: "tkt_raw4403",
          ticketSecret: "sec_raw4403",
          deviceName: "iPhone",
          devicePubKey: device.publicKeySpkiBase64Url,
        },
      }),
      onRemoteRevoked: raw4403Revoked,
    });
    const raw4403Sock = raw4403Factory("wss://mac.ts.net/ws");
    const raw4403CloseSpy = vi.fn();
    raw4403Sock.onclose = raw4403CloseSpy;
    await vi.waitFor(() => expect(raw4403Server.sessions).toHaveLength(1));
    await vi.waitFor(() => expect(raw4403Sock.readyState).toBe(1));
    raw4403Server.sessions[0]?.closeFromServer(4403, "unauthenticated close");
    await vi.waitFor(() => expect(raw4403CloseSpy).toHaveBeenCalledTimes(1));
    expect(raw4403Revoked).not.toHaveBeenCalled();

    // Case 4: authenticated e2ee.revoked frame over E2EE fires onRemoteRevoked once & onSocketClosed once
    const authRevServer = createMockE2eeServerSocketFactory(identity, {
      expectedTicketId: "tkt_authrev",
      expectedTicketSecret: "sec_authrev",
    });
    const authRevEvents: number[] = [];
    const authRevokedOnce = vi.fn();
    const authRevClose = vi.fn();
    const authRevFactory = createE2eeSocketFactory({
      createRawSocket: authRevServer.createRawSocket,
      getSessionTarget: async () => ({
        hostId: identity.hostId,
        pinnedHostPubKey: identity.hostPubKey,
        auth: {
          kind: "pair",
          ticketId: "tkt_authrev",
          ticketSecret: "sec_authrev",
          deviceName: "iPhone",
          devicePubKey: device.publicKeySpkiBase64Url,
        },
      }),
      onSocketClosed: (_t, sid) => authRevEvents.push(sid ?? -1),
      onRemoteRevoked: authRevokedOnce,
    });
    const authRevSock = authRevFactory("wss://mac.ts.net/ws");
    authRevSock.onclose = authRevClose;
    await vi.waitFor(() => expect(authRevSock.readyState).toBe(1));
    await authRevServer.sessions[0]?.sendEncryptedFromServer(
      JSON.stringify({
        t: "e2ee.revoked",
        hostId: identity.hostId,
        deviceId: "dev_test_01",
        reason: "Device token revoked",
      }),
    );
    authRevServer.sessions[0]?.closeFromServer(4403, "Device token revoked");
    await vi.waitFor(() => expect(authRevClose).toHaveBeenCalledTimes(1));
    expect(authRevokedOnce).toHaveBeenCalledTimes(1);
    expect(authRevokedOnce).toHaveBeenCalledWith(identity.hostId, "Device token revoked");
    expect(authRevEvents).toHaveLength(1);

    // Case 5: sync createRawSocket error, pre-handshake close -> onHandshakeError, and onSocketReady close -> no onopen
    const syncThrowErrors: Error[] = [];
    const syncThrowFactory = createE2eeSocketFactory({
      createRawSocket: () => {
        throw new Error("Invalid URL");
      },
      getSessionTarget: () => ({
        hostId: identity.hostId,
        pinnedHostPubKey: identity.hostPubKey,
        auth: {
          kind: "pair",
          ticketId: "t",
          ticketSecret: "s",
          deviceName: "iPhone",
          devicePubKey: device.publicKeySpkiBase64Url,
        },
      }),
      onHandshakeError: (err) => syncThrowErrors.push(err),
    });
    const syncThrowClose = vi.fn();
    const syncThrowSock = syncThrowFactory("ws://bad");
    syncThrowSock.onclose = syncThrowClose;
    await vi.waitFor(() => expect(syncThrowClose).toHaveBeenCalledTimes(1));
    expect(syncThrowErrors).toHaveLength(1);

    const refusedErrors: Error[] = [];
    const refusedFactory = createE2eeSocketFactory({
      createRawSocket: () => {
        const raw: WebSocketLike = {
          readyState: 0,
          onopen: null,
          onclose: null,
          onerror: null,
          onmessage: null,
          send() {},
          close() {},
        };
        queueMicrotask(() => {
          raw.onclose?.({ code: 1006, reason: "", wasClean: false } as CloseEvent);
        });
        return raw;
      },
      getSessionTarget: async () => ({
        hostId: identity.hostId,
        pinnedHostPubKey: identity.hostPubKey,
        auth: {
          kind: "pair",
          ticketId: "t",
          ticketSecret: "s",
          deviceName: "iPhone",
          devicePubKey: device.publicKeySpkiBase64Url,
        },
      }),
      onHandshakeError: (err) => refusedErrors.push(err),
    });
    const refusedClose = vi.fn();
    const refusedSock = refusedFactory("ws://192.168.1.99:43121/ws");
    refusedSock.onclose = refusedClose;
    await vi.waitFor(() => expect(refusedClose).toHaveBeenCalledTimes(1));
    expect(refusedErrors).toHaveLength(1);

    const forceCloseServer = createMockE2eeServerSocketFactory(identity, {
      expectedTicketId: "tkt_fc",
      expectedTicketSecret: "sec_fc",
    });
    const forceCloseOpen = vi.fn();
    const forceCloseClosed = vi.fn();
    const forceCloseFactory = createE2eeSocketFactory({
      createRawSocket: forceCloseServer.createRawSocket,
      getSessionTarget: async () => ({
        hostId: identity.hostId,
        pinnedHostPubKey: identity.hostPubKey,
        auth: {
          kind: "pair",
          ticketId: "tkt_fc",
          ticketSecret: "sec_fc",
          deviceName: "iPhone",
          devicePubKey: device.publicKeySpkiBase64Url,
        },
      }),
      onSocketReady: (_send, forceReconnect) => {
        forceReconnect();
      },
    });
    const fcSock = forceCloseFactory("wss://mac.ts.net/ws");
    fcSock.onopen = forceCloseOpen;
    fcSock.onclose = forceCloseClosed;
    await vi.waitFor(() => expect(forceCloseClosed).toHaveBeenCalledTimes(1));
    expect(forceCloseOpen).not.toHaveBeenCalled();

    // Case 7: unauthenticated raw 4403 close converts to retryable close code 1006 and does NOT trigger onRemoteRevoked
    const rawRevokedSpy = vi.fn();
    const rawRevokedCloses: number[] = [];
    const rawRevokedFactory = createE2eeSocketFactory({
      createRawSocket: () => {
        const raw: WebSocketLike = {
          readyState: 1,
          onopen: null,
          onclose: null,
          onerror: null,
          onmessage: null,
          send() {},
          close() {},
        };
        queueMicrotask(() => {
          raw.onclose?.({ code: 4403, reason: "spoofed", wasClean: false } as CloseEvent);
        });
        return raw;
      },
      getSessionTarget: async () => ({
        hostId: identity.hostId,
        pinnedHostPubKey: identity.hostPubKey,
        auth: {
          kind: "pair",
          ticketId: "t_raw_4403",
          ticketSecret: "s_raw_4403",
          deviceName: "iPhone",
          devicePubKey: device.publicKeySpkiBase64Url,
        },
      }),
      onRemoteRevoked: rawRevokedSpy,
    });
    const unauthRaw4403Sock = rawRevokedFactory("wss://mac.ts.net/ws");
    unauthRaw4403Sock.onclose = (ev: CloseEvent) => {
      rawRevokedCloses.push(ev.code);
    };
    await vi.waitFor(() => expect(rawRevokedCloses).toEqual([1006]));
    expect(rawRevokedSpy).not.toHaveBeenCalled();

    // Case 8: raw socket closing while onAuthOk awaits persistence must NOT fire onSocketReady or onopen
    let finishOnAuthOk!: () => void;
    let rawForAuthOkDrop!: WebSocketLike;
    const baseAuthServer = createMockE2eeServerSocketFactory(identity, {
      expectedTicketId: "t_drop_auth",
      expectedTicketSecret: "s_drop_auth",
    });
    const dropReady = vi.fn();
    const dropOpen = vi.fn();
    const dropErrors: Error[] = [];
    const dropCloses: number[] = [];
    const dropAuthFactory = createE2eeSocketFactory({
      createRawSocket: (url) => {
        const underlying = baseAuthServer.createRawSocket(url);
        rawForAuthOkDrop = underlying;
        return underlying;
      },
      getSessionTarget: () => ({
        hostId: identity.hostId,
        pinnedHostPubKey: identity.hostPubKey,
        auth: {
          kind: "pair",
          ticketId: "t_drop_auth",
          ticketSecret: "s_drop_auth",
          deviceName: "iPhone",
          devicePubKey: device.publicKeySpkiBase64Url,
        },
      }),
      onAuthOk: async () => {
        await new Promise<void>((resolve) => {
          finishOnAuthOk = resolve;
        });
      },
      onSocketReady: dropReady,
      onHandshakeError: (err) => dropErrors.push(err),
    });
    const dropSock = dropAuthFactory("wss://mac.ts.net/ws");
    dropSock.onopen = dropOpen;
    dropSock.onclose = (ev: CloseEvent) => dropCloses.push(ev.code);
    await vi.waitFor(() => expect(finishOnAuthOk).toBeTypeOf("function"));
    // Underlying socket closes mid-persistence before releasing onAuthOk
    rawForAuthOkDrop.close(1006, "dropped");
    finishOnAuthOk();
    await vi.waitFor(() => expect(dropCloses).toHaveLength(1));
    expect(dropReady).not.toHaveBeenCalled();
    expect(dropOpen).not.toHaveBeenCalled();
    expect(dropErrors).toHaveLength(1);

    // Case 9: queued non-auth frame + e2ee.revoked + raw close while onAuthOk awaits still fires onRemoteRevoked
    let finishDrainAuthOk!: () => void;
    let drainDeviceId = "dev_test_01";
    let rawForDrainDrop!: WebSocketLike;
    const drainServer = createMockE2eeServerSocketFactory(identity, {
      expectedTicketId: "t_drain_rev",
      expectedTicketSecret: "s_drain_rev",
    });
    const drainReady = vi.fn();
    const drainRevoked = vi.fn();
    const drainCloses: number[] = [];
    const drainFactory = createE2eeSocketFactory({
      createRawSocket: (url) => {
        const underlying = drainServer.createRawSocket(url);
        rawForDrainDrop = underlying;
        return underlying;
      },
      getSessionTarget: () => ({
        hostId: identity.hostId,
        pinnedHostPubKey: identity.hostPubKey,
        auth: {
          kind: "pair",
          ticketId: "t_drain_rev",
          ticketSecret: "s_drain_rev",
          deviceName: "iPhone",
          devicePubKey: device.publicKeySpkiBase64Url,
        },
      }),
      onAuthOk: async (authOk) => {
        drainDeviceId = authOk.deviceId;
        await new Promise<void>((resolve) => {
          finishDrainAuthOk = resolve;
        });
      },
      onSocketReady: drainReady,
      onRemoteRevoked: drainRevoked,
    });
    const drainSock = drainFactory("wss://mac.ts.net/ws");
    drainSock.onclose = (ev: CloseEvent) => drainCloses.push(ev.code);
    await vi.waitFor(() => expect(finishDrainAuthOk).toBeTypeOf("function"));
    // Queue an app frame followed by authenticated e2ee.revoked before raw socket closes mid-onAuthOk
    await drainServer.sessions[0]?.sendEncryptedFromServer(JSON.stringify({ t: "ping" }));
    await drainServer.sessions[0]?.sendEncryptedFromServer(
      JSON.stringify({
        t: "e2ee.revoked",
        hostId: identity.hostId,
        deviceId: drainDeviceId,
        reason: "Revoked while saving",
      }),
    );
    rawForDrainDrop.close(1006, "dropped");
    finishDrainAuthOk();
    await vi.waitFor(() => expect(drainRevoked).toHaveBeenCalledTimes(1));
    expect(drainReady).not.toHaveBeenCalled();
    expect(drainCloses).toEqual([4403]);

    // Case 10: unauthenticated raw 4401 during pairing degrades to retryable 1006 (authPhaseRejected: false),
    // while authenticated encrypted e2ee.auth.rejected preserves 4401 (authPhaseRejected: true).
    const raw4401Errors: Error[] = [];
    const raw4401Closes: number[] = [];
    const raw4401Factory = createE2eeSocketFactory({
      createRawSocket: () => {
        const fakeRaw: WebSocketLike = {
          readyState: 1,
          onopen: null,
          onclose: null,
          onerror: null,
          onmessage: null,
          send() {
            queueMicrotask(() => {
              fakeRaw.onclose?.({
                code: 4401,
                reason: "spoofed pair reject",
                wasClean: true,
              } as CloseEvent);
            });
          },
          close() {
            (fakeRaw as { readyState: number }).readyState = 3;
          },
        };
        return fakeRaw;
      },
      getSessionTarget: () => ({
        hostId: identity.hostId,
        pinnedHostPubKey: identity.hostPubKey,
        auth: {
          kind: "pair",
          ticketId: "t_spoof_4401",
          ticketSecret: "s_spoof_4401",
          deviceName: "iPhone",
          devicePubKey: device.publicKeySpkiBase64Url,
        },
      }),
      onHandshakeError: (err) => raw4401Errors.push(err),
    });
    const raw4401Sock = raw4401Factory("ws://192.168.1.50:43121/ws");
    raw4401Sock.onclose = (ev: CloseEvent) => raw4401Closes.push(ev.code);
    await vi.waitFor(() => expect(raw4401Closes).toEqual([1006]));
    expect(raw4401Errors[0]).toBeInstanceOf(E2eeTransportError);
    expect((raw4401Errors[0] as E2eeTransportError).authPhaseRejected).toBe(false);
    expect((raw4401Errors[0] as E2eeTransportError).closeCode).toBe(1006);

    const authRejectServer = createMockE2eeServerSocketFactory(identity, {
      expectedTicketId: "expected_only",
      expectedTicketSecret: "expected_secret",
    });
    const authRejectErrors: Error[] = [];
    const authRejectCloses: number[] = [];
    const authRejectFactory = createE2eeSocketFactory({
      createRawSocket: authRejectServer.createRawSocket,
      getSessionTarget: () => ({
        hostId: identity.hostId,
        pinnedHostPubKey: identity.hostPubKey,
        auth: {
          kind: "pair",
          ticketId: "wrong_ticket",
          ticketSecret: "wrong_secret",
          deviceName: "iPhone",
          devicePubKey: device.publicKeySpkiBase64Url,
        },
      }),
      onHandshakeError: (err) => authRejectErrors.push(err),
    });
    const authRejectSock = authRejectFactory("ws://192.168.1.50:43121/ws");
    authRejectSock.onclose = (ev: CloseEvent) => authRejectCloses.push(ev.code);
    await vi.waitFor(() => expect(authRejectCloses).toEqual([4401]));
    expect(authRejectErrors[0]).toBeInstanceOf(E2eeTransportError);
    expect((authRejectErrors[0] as E2eeTransportError).authPhaseRejected).toBe(true);
    expect((authRejectErrors[0] as E2eeTransportError).closeCode).toBe(4401);
  });
});
