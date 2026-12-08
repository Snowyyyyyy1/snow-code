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
  E2EE_HTTP_MAX_CHUNK_PLAINTEXT_BYTES,
  E2eeDirection,
  E2eeError,
  ReplayWindow,
  bytesToUtf8,
  concatBytes,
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
    expect(state.pairingSecret.every((byte) => byte === 0)).toBe(true);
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
