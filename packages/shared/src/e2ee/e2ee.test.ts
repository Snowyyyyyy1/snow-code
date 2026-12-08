import { describe, expect, it } from "vite-plus/test";

import {
  getE2eePairingSecretFromUrl,
  resolveRemotePairingTarget,
  setE2eePairingSecretOnUrl,
  stripPairingTokenFromUrl,
} from "../remote.ts";
import { buildHttpChunkNonce, buildWsNonce, randomBytes } from "./crypto.ts";
import {
  E2eeWsChannel,
  encodeWsInitFrame,
  openWsFrame,
  parseWsInitFrame,
  sealWsFrame,
  verifyWsInitFrame,
} from "./frames.ts";
import {
  createClientHandshake,
  deriveHttpRequestKeys,
  deriveWsSessionKeys,
  finishClientHandshake,
  generatePairingSecret,
  respondServerHandshake,
} from "./handshake.ts";
import {
  E2eeHttpChunkDecoder,
  decryptHttpMessage,
  encryptHttpChunks,
  encryptHttpMessage,
  formatE2eeHttpHeader,
  parseE2eeHttpHeader,
  parseHttpHeaderJson,
  verifyE2eeHttpHeader,
  type E2eeHttpRequestHeader,
  type E2eeHttpResponseHeader,
} from "./httpTunnel.ts";
import {
  E2EE_CIPHER_SUITES,
  E2EE_HTTP_MAX_CHUNK_PLAINTEXT_BYTES,
  E2EE_MLKEM768_CIPHERTEXT_BYTES,
  E2EE_MLKEM768_PUBLIC_KEY_BYTES,
  E2eeDirection,
  E2eeError,
  ReplayWindow,
  bytesToUtf8,
  concatBytes,
  fromBase64Url,
  toBase64Url,
  utf8ToBytes,
} from "./protocol.ts";

describe("e2ee protocol core", () => {
  it("completes 1-RTT mutual-auth X25519+PSK handshake and derives identical K_dev", () => {
    const pairingSecret = generatePairingSecret();
    const environmentId = "env-mac-mini";

    const { request, state } = createClientHandshake({
      pairingToken: "tok-123",
      pairingSecret,
      environmentId,
    });
    const { response, derived: serverDerived } = respondServerHandshake({
      request,
      pairingSecret,
      environmentId,
    });
    const clientDerived = finishClientHandshake({ state, response });

    expect(clientDerived.deviceKeyIdB64u).toBe(serverDerived.deviceKeyIdB64u);
    expect(clientDerived.deviceKey).toEqual(serverDerived.deviceKey);
    expect(clientDerived.suite).toBe("v2-pq");
    expect(serverDerived.suite).toBe("v2-pq");
    expect(clientDerived.cipherSuite).toBe(E2EE_CIPHER_SUITES["v2-pq"]);
    expect(request.version).toBe("v2-pq");
    expect(fromBase64Url(request.clientKemPub!).byteLength).toBe(E2EE_MLKEM768_PUBLIC_KEY_BYTES);
    expect(response.version).toBe("v2-pq");
    expect(fromBase64Url(response.kemCiphertext!).byteLength).toBe(E2EE_MLKEM768_CIPHERTEXT_BYTES);
    expect(state.pairingSecret.every((byte) => byte === 0)).toBe(true);
    expect(state.clientEphemeralPriv.every((byte) => byte === 0)).toBe(true);
    expect(state.clientKemPriv!.every((byte) => byte === 0)).toBe(true);
  });

  it("rejects tampered ML-KEM-768 public key, KEM ciphertext, and partial v2-pq requests", () => {
    const pairingSecret = generatePairingSecret();
    const environmentId = "env-mac-mini";

    const { request, state } = createClientHandshake({
      pairingToken: "tok-pq-tamper",
      pairingSecret,
      environmentId,
    });

    // Attacker flips a byte in clientKemPub -> clientProofV2 fails.
    const badKemPub = fromBase64Url(request.clientKemPub!);
    badKemPub[0] = (badKemPub[0] ?? 0) ^ 0x01;
    expect(() =>
      respondServerHandshake({
        request: { ...request, clientKemPub: toBase64Url(badKemPub) },
        pairingSecret,
        environmentId,
      }),
    ).toThrow(E2eeError);

    // Partial v2-pq request (missing clientProofV2) must fail closed, never downgrade to v1.
    const { clientProofV2: _omitted, ...partialV2 } = request;
    expect(() =>
      respondServerHandshake({
        request: partialV2,
        pairingSecret,
        environmentId,
      }),
    ).toThrow(E2eeError);

    // Attacker flips a byte in server kemCiphertext -> implicit rejection + transcript mismatch fails serverProof.
    const { response } = respondServerHandshake({
      request,
      pairingSecret,
      environmentId,
    });
    const badKemCt = fromBase64Url(response.kemCiphertext!);
    badKemCt[17] = (badKemCt[17] ?? 0) ^ 0x80;
    expect(() =>
      finishClientHandshake({
        state,
        response: { ...response, kemCiphertext: toBase64Url(badKemCt) },
      }),
    ).toThrow(E2eeError);

    // Truncated kemCiphertext rejected as invalid_format.
    expect(() =>
      finishClientHandshake({
        state,
        response: { ...response, kemCiphertext: toBase64Url(randomBytes(64)) },
      }),
    ).toThrow(E2eeError);
  });

  it("interoperates bidirectionally with v1 clients and v1 servers while preserving PSK auth", async () => {
    const pairingSecret = generatePairingSecret();
    const environmentId = "env-interop";

    // 1. v2-pq server <-> legacy v1 client
    const v1Client = createClientHandshake({
      pairingToken: "tok-v1-client",
      pairingSecret,
      environmentId,
      suite: "v1",
    });
    expect(v1Client.request.version).toBeUndefined();
    expect(v1Client.request.clientKemPub).toBeUndefined();

    const v2ServerReply = respondServerHandshake({
      request: v1Client.request,
      pairingSecret,
      environmentId,
    });
    expect(v2ServerReply.derived.suite).toBe("v1");
    expect(v2ServerReply.derived.cipherSuite).toBe(E2EE_CIPHER_SUITES.v1);
    expect(v2ServerReply.response.version).toBeUndefined();
    expect(v2ServerReply.response.kemCiphertext).toBeUndefined();

    const v1ClientDerived = finishClientHandshake({
      state: v1Client.state,
      response: v2ServerReply.response,
    });
    expect(v1ClientDerived.suite).toBe("v1");
    expect(v1ClientDerived.deviceKey).toEqual(v2ServerReply.derived.deviceKey);

    // 2. v2-pq client <-> legacy v1 server (single 1-RTT without burning pairingToken)
    const v2Client = createClientHandshake({
      pairingToken: "tok-v2-client",
      pairingSecret,
      environmentId,
    });
    expect(JSON.stringify(v2Client.request).length).toBeLessThan(4_096);

    const v1ServerReply = respondServerHandshake({
      request: v2Client.request,
      pairingSecret,
      environmentId,
      supportedSuites: ["v1"],
    });
    expect(v1ServerReply.derived.suite).toBe("v1");
    expect(v1ServerReply.response.version).toBeUndefined();

    // Strict PQ-only client rejects v1 downgrade.
    expect(() =>
      finishClientHandshake({
        state: v2Client.state,
        response: v1ServerReply.response,
        requirePostQuantum: true,
      }),
    ).toThrow(E2eeError);

    // Default client falls back to v1+PSK cleanly and can exchange encrypted payloads.
    const v2ClientFallback = finishClientHandshake({
      state: v2Client.state,
      response: v1ServerReply.response,
    });
    expect(v2ClientFallback.suite).toBe("v1");
    expect(v2ClientFallback.deviceKey).toEqual(v1ServerReply.derived.deviceKey);

    // Wrong PSK still rejected on v1 fallback (never plaintext downgrade).
    const wrongPskClient = createClientHandshake({
      pairingToken: "tok-wrong-psk",
      pairingSecret: generatePairingSecret(),
      environmentId,
    });
    expect(() =>
      respondServerHandshake({
        request: wrongPskClient.request,
        pairingSecret,
        environmentId,
        supportedSuites: ["v1"],
      }),
    ).toThrow(E2eeError);

    // Roundtrip large encrypted HTTP payload with v2-pq derived deviceKey.
    const pqClient = createClientHandshake({
      pairingToken: "tok-pq-roundtrip",
      pairingSecret,
      environmentId,
    });
    const pqServer = respondServerHandshake({
      request: pqClient.request,
      pairingSecret,
      environmentId,
    });
    const pqDerived = finishClientHandshake({
      state: pqClient.state,
      response: pqServer.response,
    });
    expect(pqDerived.suite).toBe("v2-pq");

    const reqNonce = randomBytes(16);
    const clientHttpKeys = deriveHttpRequestKeys({
      deviceKey: pqDerived.deviceKey,
      deviceKeyId: pqDerived.deviceKeyId,
      environmentId,
      reqNonce,
    });
    const serverHttpKeys = deriveHttpRequestKeys({
      deviceKey: pqServer.derived.deviceKey,
      deviceKeyId: pqServer.derived.deviceKeyId,
      environmentId,
      reqNonce,
    });
    const bigBody = new Uint8Array(150_000);
    for (let i = 0; i < bigBody.byteLength; i += 1) {
      bigBody[i] = (i * 29 + 7) & 0xff;
    }
    const cipher = await encryptHttpMessage({
      key: clientHttpKeys.requestKey,
      reqNonce,
      direction: E2eeDirection.ClientToServer,
      header: { method: "POST", path: "/api/pq-upload", headers: {} },
      body: bigBody,
    });
    const opened = await decryptHttpMessage<E2eeHttpRequestHeader>({
      key: serverHttpKeys.requestKey,
      reqNonce,
      direction: E2eeDirection.ClientToServer,
      ciphertext: cipher,
    });
    expect(opened.body).toEqual(bigBody);
    const tamperedCipher = new Uint8Array(cipher);
    tamperedCipher[tamperedCipher.byteLength - 1] =
      (tamperedCipher[tamperedCipher.byteLength - 1] ?? 0) ^ 0x01;
    await expect(
      decryptHttpMessage({
        key: serverHttpKeys.requestKey,
        reqNonce,
        direction: E2eeDirection.ClientToServer,
        ciphertext: tamperedCipher,
      }),
    ).rejects.toMatchObject({ code: "auth_failed" });
  });

  it("rejects MITM tampering during handshake", () => {
    const pairingSecret = generatePairingSecret();
    const environmentId = "env-mac-mini";

    const { request, state } = createClientHandshake({
      pairingToken: "tok-123",
      pairingSecret,
      environmentId,
    });

    // Attacker replaces client ephemeral public key without knowing pairingSecret.
    const mitmClientPub = toBase64Url(randomBytes(32));
    expect(() =>
      respondServerHandshake({
        request: { ...request, clientEphemeralPub: mitmClientPub },
        pairingSecret,
        environmentId,
      }),
    ).toThrow(E2eeError);

    // Wrong environmentId fails clientProof.
    expect(() =>
      respondServerHandshake({
        request,
        pairingSecret,
        environmentId: "env-wrong",
      }),
    ).toThrow(E2eeError);

    // Attacker replaces server ephemeral public key in response.
    const { response } = respondServerHandshake({
      request,
      pairingSecret,
      environmentId,
    });
    expect(() =>
      finishClientHandshake({
        state,
        response: { ...response, serverEphemeralPub: toBase64Url(randomBytes(32)) },
      }),
    ).toThrow(E2eeError);

    // Attacker tampers with deviceKeyId in response.
    expect(() =>
      finishClientHandshake({
        state,
        response: { ...response, deviceKeyId: toBase64Url(randomBytes(16)) },
      }),
    ).toThrow(E2eeError);
  });

  it("builds deterministic nonces with direction separation", () => {
    const c2s0 = buildWsNonce(E2eeDirection.ClientToServer, 0n);
    const s2c0 = buildWsNonce(E2eeDirection.ServerToClient, 0n);
    const c2s1 = buildWsNonce(E2eeDirection.ClientToServer, 1n);
    expect(c2s0).not.toEqual(s2c0);
    expect(c2s0).not.toEqual(c2s1);
    expect(c2s0[0]).toBe(0);
    expect(s2c0[0]).toBe(1);

    const req0 = buildHttpChunkNonce(E2eeDirection.ClientToServer, 0);
    const res0 = buildHttpChunkNonce(E2eeDirection.ServerToClient, 0);
    expect(req0).not.toEqual(res0);
  });

  it("supports 0-RTT WS init and bidirectional encrypted frames with replay/tamper protection", async () => {
    const deviceKey = randomBytes(32);
    const deviceKeyId = randomBytes(16);
    const connNonce = randomBytes(16);
    const environmentId = "env-mac-mini";
    const nowSec = 1_760_000_000;

    const initFrame = encodeWsInitFrame({
      deviceKey,
      deviceKeyId,
      connNonce,
      unixSec: nowSec,
    });
    const parsedInit = parseWsInitFrame(initFrame);
    verifyWsInitFrame({ parsed: parsedInit, deviceKey, nowSec });

    const replayWindow = new ReplayWindow();
    replayWindow.checkAndRecord(
      `ws:${toBase64Url(parsedInit.connNonce)}`,
      parsedInit.unixSec,
      nowSec,
    );
    expect(() =>
      replayWindow.checkAndRecord(
        `ws:${toBase64Url(parsedInit.connNonce)}`,
        parsedInit.unixSec,
        nowSec,
      ),
    ).toThrow(E2eeError);

    expect(() =>
      verifyWsInitFrame({ parsed: parsedInit, deviceKey, nowSec: nowSec + 120 }),
    ).toThrow(E2eeError);

    const tamperedInit = new Uint8Array(initFrame);
    tamperedInit[tamperedInit.byteLength - 1] =
      (tamperedInit[tamperedInit.byteLength - 1] ?? 0) ^ 0xff;
    expect(() =>
      verifyWsInitFrame({ parsed: parseWsInitFrame(tamperedInit), deviceKey, nowSec }),
    ).toThrow(E2eeError);

    const keys = deriveWsSessionKeys({
      deviceKey,
      deviceKeyId,
      environmentId,
      connNonce,
    });
    expect(keys.clientToServerKey).not.toEqual(keys.serverToClientKey);

    const client = new E2eeWsChannel({ role: "client", ...keys });
    const server = new E2eeWsChannel({ role: "server", ...keys });

    const c2sFrame0 = await client.seal(utf8ToBytes('{"_tag":"Ping"}'));
    const c2sFrame1 = await client.seal(utf8ToBytes('{"_tag":"Request","id":"1"}'));

    // Cross-direction reflection rejected.
    await expect(client.open(c2sFrame0)).rejects.toMatchObject({ code: "invalid_direction" });

    // Out-of-order frame rejected.
    await expect(server.open(c2sFrame1)).rejects.toMatchObject({ code: "replay" });

    const opened0 = await server.open(c2sFrame0);
    expect(bytesToUtf8(opened0.plaintext)).toBe('{"_tag":"Ping"}');
    expect(opened0.seq).toBe(0n);

    // Replay of already-consumed seq=0 rejected.
    await expect(server.open(c2sFrame0)).rejects.toMatchObject({ code: "replay" });

    // Ciphertext tamper rejected.
    const tampered1 = new Uint8Array(c2sFrame1);
    tampered1[tampered1.byteLength - 1] = (tampered1[tampered1.byteLength - 1] ?? 0) ^ 0x01;
    await expect(server.open(tampered1)).rejects.toMatchObject({ code: "auth_failed" });

    // Wrong connIdHash AAD rejected.
    await expect(
      openWsFrame({
        key: keys.clientToServerKey,
        expectedDirection: E2eeDirection.ClientToServer,
        expectedSeq: 1n,
        connIdHash: randomBytes(8),
        frame: c2sFrame1,
      }),
    ).rejects.toMatchObject({ code: "auth_failed" });

    const opened1 = await server.open(c2sFrame1);
    expect(bytesToUtf8(opened1.plaintext)).toBe('{"_tag":"Request","id":"1"}');

    const s2cFrame0 = await server.seal(utf8ToBytes('{"_tag":"Exit","id":"1"}'));
    const clientOpened0 = await client.open(s2cFrame0);
    expect(bytesToUtf8(clientOpened0.plaintext)).toBe('{"_tag":"Exit","id":"1"}');

    // Compressed flag round-trips under AAD.
    const compressedFrame = await sealWsFrame({
      key: keys.clientToServerKey,
      direction: E2eeDirection.ClientToServer,
      seq: 2n,
      connIdHash: keys.connIdHash,
      plaintext: utf8ToBytes("compressed-payload"),
      compressed: true,
    });
    const openedCompressed = await server.open(compressedFrame);
    expect(openedCompressed.compressed).toBe(true);
  });

  it("encodes, verifies, and streams 64 KiB+ HTTP tunnel payloads with truncation/reorder protection", async () => {
    const deviceKey = randomBytes(32);
    const deviceKeyId = randomBytes(16);
    const reqNonce = randomBytes(16);
    const environmentId = "env-mac-mini";
    const nowSec = 1_760_000_000;

    const headerValue = formatE2eeHttpHeader({
      deviceKey,
      deviceKeyId,
      reqNonce,
      unixSec: nowSec,
    });
    const parsedHeader = parseE2eeHttpHeader(headerValue);
    verifyE2eeHttpHeader({ parsed: parsedHeader, deviceKey, nowSec });

    expect(() =>
      verifyE2eeHttpHeader({ parsed: parsedHeader, deviceKey, nowSec: nowSec + 90 }),
    ).toThrow(E2eeError);
    expect(() =>
      verifyE2eeHttpHeader({ parsed: parsedHeader, deviceKey: randomBytes(32), nowSec }),
    ).toThrow(E2eeError);

    const { requestKey, responseKey } = deriveHttpRequestKeys({
      deviceKey,
      deviceKeyId,
      environmentId,
      reqNonce,
    });

    // Empty body request (1 chunk: header + final).
    const emptyReqHeader: E2eeHttpRequestHeader = {
      method: "GET",
      path: "/api/projects?limit=20",
      headers: { authorization: "Bearer secret-token" },
    };
    const emptyCipher = await encryptHttpMessage({
      key: requestKey,
      reqNonce,
      direction: E2eeDirection.ClientToServer,
      header: emptyReqHeader,
    });
    const emptyDecoded = await decryptHttpMessage<E2eeHttpRequestHeader>({
      key: requestKey,
      reqNonce,
      direction: E2eeDirection.ClientToServer,
      ciphertext: emptyCipher,
    });
    expect(emptyDecoded.header).toEqual(emptyReqHeader);
    expect(emptyDecoded.body.byteLength).toBe(0);

    // Large payload (> 3 chunks of 64 KiB) delivered in uneven network slices.
    const largePayload = new Uint8Array(E2EE_HTTP_MAX_CHUNK_PLAINTEXT_BYTES * 3 + 12_345);
    for (let i = 0; i < largePayload.byteLength; i += 1) {
      largePayload[i] = (i * 31) & 0xff;
    }
    const uploadHeader: E2eeHttpRequestHeader = {
      method: "POST",
      path: "/api/attachments/upload",
      headers: { "content-type": "application/octet-stream" },
    };
    const encodedChunks: Array<Uint8Array> = [];
    for await (const chunk of encryptHttpChunks({
      key: requestKey,
      reqNonce,
      direction: E2eeDirection.ClientToServer,
      header: uploadHeader,
      body: [largePayload.subarray(0, 70_000), largePayload.subarray(70_000)],
    })) {
      encodedChunks.push(chunk);
    }
    expect(encodedChunks.length).toBe(6);

    const wireBytes = concatBytes(...encodedChunks);
    const decoder = new E2eeHttpChunkDecoder({
      key: requestKey,
      reqNonce,
      direction: E2eeDirection.ClientToServer,
    });
    const decodedBodyParts: Array<Uint8Array> = [];
    let decodedHeader: E2eeHttpRequestHeader | undefined;
    for (let offset = 0; offset < wireBytes.byteLength; offset += 4_099) {
      const pieces = await decoder.push(wireBytes.subarray(offset, offset + 4_099));
      for (const piece of pieces) {
        if (piece.isHeader) {
          decodedHeader = parseHttpHeaderJson<E2eeHttpRequestHeader>(piece.plaintext);
        } else {
          decodedBodyParts.push(piece.plaintext);
        }
      }
    }
    decoder.finish();
    expect(decodedHeader).toEqual(uploadHeader);
    expect(concatBytes(...decodedBodyParts)).toEqual(largePayload);

    // Truncated stream (missing final chunk) must fail finish().
    const truncatedDecoder = new E2eeHttpChunkDecoder({
      key: requestKey,
      reqNonce,
      direction: E2eeDirection.ClientToServer,
    });
    await truncatedDecoder.push(concatBytes(...encodedChunks.slice(0, 4)));
    expect(() => truncatedDecoder.finish()).toThrow(E2eeError);

    // Reordered body chunks must fail.
    const reorderedDecoder = new E2eeHttpChunkDecoder({
      key: requestKey,
      reqNonce,
      direction: E2eeDirection.ClientToServer,
    });
    await expect(
      reorderedDecoder.push(concatBytes(encodedChunks[0]!, encodedChunks[2]!, encodedChunks[1]!)),
    ).rejects.toMatchObject({ code: "replay" });

    // Response encrypted with responseKey cannot be decrypted with requestKey or wrong reqNonce.
    const resHeader: E2eeHttpResponseHeader = {
      status: 200,
      headers: { "content-type": "application/json" },
    };
    const resCipher = await encryptHttpMessage({
      key: responseKey,
      reqNonce,
      direction: E2eeDirection.ServerToClient,
      header: resHeader,
      body: utf8ToBytes('{"ok":true}'),
    });
    await expect(
      decryptHttpMessage({
        key: requestKey,
        reqNonce,
        direction: E2eeDirection.ClientToServer,
        ciphertext: resCipher,
      }),
    ).rejects.toMatchObject({ code: "auth_failed" });
    await expect(
      decryptHttpMessage({
        key: responseKey,
        reqNonce: randomBytes(16),
        direction: E2eeDirection.ServerToClient,
        ciphertext: resCipher,
      }),
    ).rejects.toMatchObject({ code: "auth_failed" });
  });

  it("carries and strips the E2EE pairing secret in pairing URL fragments", () => {
    const secret = toBase64Url(generatePairingSecret());
    const base = new URL("https://mini.r2.relay.example.com/#token=pair-tok-1");
    const withSecret = setE2eePairingSecretOnUrl(base, secret);

    expect(getE2eePairingSecretFromUrl(withSecret)).toBe(secret);
    const resolved = resolveRemotePairingTarget({ pairingUrl: withSecret.toString() });
    expect(resolved.credential).toBe("pair-tok-1");
    expect(resolved.e2eePairingSecret).toBe(secret);

    const stripped = stripPairingTokenFromUrl(withSecret);
    expect(getE2eePairingSecretFromUrl(stripped)).toBeNull();
    expect(stripped.hash).toBe("");
  });
});
