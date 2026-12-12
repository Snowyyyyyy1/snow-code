/**
 * [INPUT]: depends on the key exchange primitives and protocol constants.
 * [OUTPUT]: provides the pairing handshake and the key derivation for each transport.
 * [POS]: keeps the purposes of RPC, preview tunnel and socket gateway keys apart.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import {
  generateMlKem768KeyPair,
  generateX25519KeyPair,
  hkdfSha256,
  hmacSha256,
  mlKem768Decapsulate,
  mlKem768Encapsulate,
  randomBytes,
  sha256,
  x25519SharedSecret,
} from "./crypto.ts";
import {
  E2EE_AES_KEY_BYTES,
  E2EE_CONN_ID_HASH_BYTES,
  E2EE_CONN_NONCE_BYTES,
  E2EE_DEFAULT_HANDSHAKE_SUITE,
  E2EE_DEVICE_KEY_ID_BYTES,
  E2EE_HANDSHAKE_SUITES,
  E2EE_MLKEM768_CIPHERTEXT_BYTES,
  E2EE_MLKEM768_PUBLIC_KEY_BYTES,
  E2EE_MLKEM768_SHARED_SECRET_BYTES,
  E2EE_PAIRING_SECRET_BYTES,
  E2EE_REQ_NONCE_BYTES,
  E2eeError,
  type E2eeHandshakeSuite,
  concatBytes,
  equalBytes,
  formatE2eeCipherSuite,
  fromBase64Url,
  toBase64Url,
  utf8ToBytes,
} from "./protocol.ts";

const CLIENT_PROOF_DOMAIN = utf8ToBytes("snow-e2ee-v1-c2s|");
const SERVER_PROOF_DOMAIN = utf8ToBytes("snow-e2ee-v1-s2c|");
const DEVICE_ROOT_INFO_PREFIX = "snow-e2ee-v1-device-root|";

const CLIENT_PROOF_V2_DOMAIN = utf8ToBytes("snow-e2ee-v2-pq-c2s|");
const SERVER_PROOF_V2_DOMAIN = utf8ToBytes("snow-e2ee-v2-pq-s2c|");
const TRANSCRIPT_V2_DOMAIN = utf8ToBytes("snow-e2ee-v2-pq-transcript|");
const DEVICE_ROOT_V2_INFO_PREFIX = utf8ToBytes("snow-e2ee-v2-pq-device-root|");
const PIPE_BYTE = utf8ToBytes("|");

const WS_SESSION_INFO_PREFIX = "snow-e2ee-v1-ws|";
// Preview connections derive their own key, so their frames never open on RPC.
export const previewDeviceKey = (deviceKey: Uint8Array) =>
  hmacSha256(deviceKey, utf8ToBytes("snow-e2ee-v1-preview"));
// The socket gateway derives its own key too, so its frames never open on RPC or preview.
export const socketDeviceKey = (deviceKey: Uint8Array) =>
  hmacSha256(deviceKey, utf8ToBytes("snow-e2ee-v1-socket"));

const HTTP_REQUEST_INFO_PREFIX = "snow-e2ee-v1-http|";
const HANDSHAKE_NONCE_BYTES = 16;

export interface E2eeHandshakeRequest {
  readonly version?: E2eeHandshakeSuite;
  readonly pairingToken: string;
  readonly clientEphemeralPub: string;
  readonly clientKemPub?: string;
  readonly clientNonce: string;
  readonly clientProof: string;
  readonly clientProofV2?: string;
}

export interface E2eeHandshakeResponse {
  readonly version?: E2eeHandshakeSuite;
  readonly serverEphemeralPub: string;
  readonly kemCiphertext?: string;
  readonly serverNonce: string;
  readonly deviceKeyId: string;
  readonly serverProof: string;
}

export interface ClientHandshakeState {
  readonly requestedSuite: E2eeHandshakeSuite;
  readonly environmentId: string;
  readonly pairingSecret: Uint8Array;
  readonly clientEphemeralPriv: Uint8Array;
  readonly clientEphemeralPub: Uint8Array;
  readonly clientKemPriv?: Uint8Array;
  readonly clientKemPub?: Uint8Array;
  readonly clientNonce: Uint8Array;
}

export interface DerivedDeviceKey {
  readonly suite: E2eeHandshakeSuite;
  readonly cipherSuite: string;
  readonly deviceKeyId: Uint8Array;
  readonly deviceKeyIdB64u: string;
  readonly deviceKey: Uint8Array;
}

const computeClientProof = (
  pairingSecret: Uint8Array,
  environmentId: string,
  clientEphemeralPub: Uint8Array,
  clientNonce: Uint8Array,
): Uint8Array =>
  hmacSha256(
    pairingSecret,
    concatBytes(CLIENT_PROOF_DOMAIN, utf8ToBytes(environmentId), clientEphemeralPub, clientNonce),
  );

const computeClientProofV2 = (
  pairingSecret: Uint8Array,
  environmentId: string,
  clientEphemeralPub: Uint8Array,
  clientKemPub: Uint8Array,
  clientNonce: Uint8Array,
): Uint8Array =>
  hmacSha256(
    pairingSecret,
    concatBytes(
      CLIENT_PROOF_V2_DOMAIN,
      utf8ToBytes(environmentId),
      clientEphemeralPub,
      clientKemPub,
      clientNonce,
    ),
  );

const deriveDeviceRootKey = (input: {
  readonly sharedSecret: Uint8Array;
  readonly pairingSecret: Uint8Array;
  readonly clientNonce: Uint8Array;
  readonly serverNonce: Uint8Array;
  readonly environmentId: string;
}): Uint8Array =>
  hkdfSha256(
    concatBytes(input.sharedSecret, input.pairingSecret),
    concatBytes(input.clientNonce, input.serverNonce),
    `${DEVICE_ROOT_INFO_PREFIX}${input.environmentId}`,
    E2EE_AES_KEY_BYTES,
  );

const computeTranscriptHashV2 = (input: {
  readonly environmentId: string;
  readonly clientEphemeralPub: Uint8Array;
  readonly clientKemPub: Uint8Array;
  readonly clientNonce: Uint8Array;
  readonly serverEphemeralPub: Uint8Array;
  readonly kemCiphertext: Uint8Array;
  readonly serverNonce: Uint8Array;
  readonly deviceKeyId: Uint8Array;
}): Uint8Array =>
  sha256(
    concatBytes(
      TRANSCRIPT_V2_DOMAIN,
      utf8ToBytes(input.environmentId),
      input.clientEphemeralPub,
      input.clientKemPub,
      input.clientNonce,
      input.serverEphemeralPub,
      input.kemCiphertext,
      input.serverNonce,
      input.deviceKeyId,
    ),
  );

const deriveDeviceRootKeyV2 = (input: {
  readonly x25519Secret: Uint8Array;
  readonly mlKemSecret: Uint8Array;
  readonly pairingSecret: Uint8Array;
  readonly clientNonce: Uint8Array;
  readonly serverNonce: Uint8Array;
  readonly environmentId: string;
  readonly transcriptHash: Uint8Array;
}): Uint8Array =>
  hkdfSha256(
    concatBytes(input.x25519Secret, input.mlKemSecret, input.pairingSecret),
    concatBytes(input.clientNonce, input.serverNonce),
    concatBytes(
      DEVICE_ROOT_V2_INFO_PREFIX,
      utf8ToBytes(input.environmentId),
      PIPE_BYTE,
      input.transcriptHash,
    ),
    E2EE_AES_KEY_BYTES,
  );

const computeServerProof = (input: {
  readonly deviceKey: Uint8Array;
  readonly environmentId: string;
  readonly clientEphemeralPub: Uint8Array;
  readonly clientNonce: Uint8Array;
  readonly serverEphemeralPub: Uint8Array;
  readonly serverNonce: Uint8Array;
  readonly deviceKeyId: Uint8Array;
}): Uint8Array => {
  const transcriptHash = sha256(
    concatBytes(
      utf8ToBytes(input.environmentId),
      input.clientEphemeralPub,
      input.clientNonce,
      input.serverEphemeralPub,
      input.serverNonce,
      input.deviceKeyId,
    ),
  );
  return hmacSha256(input.deviceKey, concatBytes(SERVER_PROOF_DOMAIN, transcriptHash));
};

const computeServerProofV2 = (deviceKey: Uint8Array, transcriptHash: Uint8Array): Uint8Array =>
  hmacSha256(deviceKey, concatBytes(SERVER_PROOF_V2_DOMAIN, transcriptHash));

export const generatePairingSecret = (): Uint8Array => randomBytes(E2EE_PAIRING_SECRET_BYTES);

const generateDeviceKeyId = (): Uint8Array => randomBytes(E2EE_DEVICE_KEY_ID_BYTES);

export const createClientHandshake = (input: {
  readonly pairingToken: string;
  readonly pairingSecret: Uint8Array;
  readonly environmentId: string;
  readonly suite?: E2eeHandshakeSuite;
}): { readonly request: E2eeHandshakeRequest; readonly state: ClientHandshakeState } => {
  if (input.pairingSecret.byteLength !== E2EE_PAIRING_SECRET_BYTES) {
    throw new E2eeError("invalid_format", "Pairing secret must be 32 bytes.");
  }
  const suite = input.suite ?? E2EE_DEFAULT_HANDSHAKE_SUITE;
  const keyPair = generateX25519KeyPair();
  const clientNonce = randomBytes(HANDSHAKE_NONCE_BYTES);
  const clientProof = computeClientProof(
    input.pairingSecret,
    input.environmentId,
    keyPair.publicKey,
    clientNonce,
  );

  if (suite === "v1") {
    return {
      request: {
        pairingToken: input.pairingToken,
        clientEphemeralPub: toBase64Url(keyPair.publicKey),
        clientNonce: toBase64Url(clientNonce),
        clientProof: toBase64Url(clientProof),
      },
      state: {
        requestedSuite: "v1",
        environmentId: input.environmentId,
        pairingSecret: new Uint8Array(input.pairingSecret),
        clientEphemeralPriv: keyPair.privateKey,
        clientEphemeralPub: keyPair.publicKey,
        clientNonce,
      },
    };
  }

  const kemKeyPair = generateMlKem768KeyPair();
  const clientProofV2 = computeClientProofV2(
    input.pairingSecret,
    input.environmentId,
    keyPair.publicKey,
    kemKeyPair.publicKey,
    clientNonce,
  );

  return {
    request: {
      version: "v2-pq",
      pairingToken: input.pairingToken,
      clientEphemeralPub: toBase64Url(keyPair.publicKey),
      clientKemPub: toBase64Url(kemKeyPair.publicKey),
      clientNonce: toBase64Url(clientNonce),
      clientProof: toBase64Url(clientProof),
      clientProofV2: toBase64Url(clientProofV2),
    },
    state: {
      requestedSuite: "v2-pq",
      environmentId: input.environmentId,
      pairingSecret: new Uint8Array(input.pairingSecret),
      clientEphemeralPriv: keyPair.privateKey,
      clientEphemeralPub: keyPair.publicKey,
      clientKemPriv: kemKeyPair.secretKey,
      clientKemPub: kemKeyPair.publicKey,
      clientNonce,
    },
  };
};

export const respondServerHandshake = (input: {
  readonly request: E2eeHandshakeRequest;
  readonly pairingSecret: Uint8Array;
  readonly environmentId: string;
  readonly deviceKeyId?: Uint8Array;
  readonly supportedSuites?: ReadonlyArray<E2eeHandshakeSuite>;
  readonly requirePostQuantum?: boolean;
}): {
  readonly response: E2eeHandshakeResponse;
  readonly derived: DerivedDeviceKey;
} => {
  if (input.pairingSecret.byteLength !== E2EE_PAIRING_SECRET_BYTES) {
    throw new E2eeError("invalid_format", "Pairing secret must be 32 bytes.");
  }
  const reqVersion = input.request.version;
  if (
    reqVersion !== undefined &&
    !(E2EE_HANDSHAKE_SUITES as ReadonlyArray<string>).includes(reqVersion)
  ) {
    throw new E2eeError(
      "invalid_version",
      `Unsupported E2EE handshake version: ${String(reqVersion)}`,
    );
  }

  const clientEphemeralPub = fromBase64Url(input.request.clientEphemeralPub);
  const clientNonce = fromBase64Url(input.request.clientNonce);
  const clientProof = fromBase64Url(input.request.clientProof);
  if (
    clientEphemeralPub.byteLength !== 32 ||
    clientNonce.byteLength !== HANDSHAKE_NONCE_BYTES ||
    clientProof.byteLength !== 32
  ) {
    throw new E2eeError("invalid_format", "Malformed client handshake fields.");
  }

  const supported = input.supportedSuites ?? ["v2-pq", "v1"];
  const serverSupportsV2 = supported.includes("v2-pq");
  const wantsV2 =
    reqVersion === "v2-pq" ||
    input.request.clientKemPub !== undefined ||
    input.request.clientProofV2 !== undefined;

  if (wantsV2 && serverSupportsV2) {
    if (
      reqVersion !== "v2-pq" ||
      typeof input.request.clientKemPub !== "string" ||
      typeof input.request.clientProofV2 !== "string"
    ) {
      throw new E2eeError("invalid_format", "Malformed v2-pq client handshake fields.");
    }
    const clientKemPub = fromBase64Url(input.request.clientKemPub);
    const clientProofV2 = fromBase64Url(input.request.clientProofV2);
    if (
      clientKemPub.byteLength !== E2EE_MLKEM768_PUBLIC_KEY_BYTES ||
      clientProofV2.byteLength !== 32
    ) {
      throw new E2eeError("invalid_format", "Malformed v2-pq ML-KEM-768 handshake fields.");
    }

    const expectedClientProofV2 = computeClientProofV2(
      input.pairingSecret,
      input.environmentId,
      clientEphemeralPub,
      clientKemPub,
      clientNonce,
    );
    if (!equalBytes(clientProofV2, expectedClientProofV2)) {
      throw new E2eeError("auth_failed", "Client v2-pq handshake proof verification failed.");
    }

    const serverKeyPair = generateX25519KeyPair();
    const serverNonce = randomBytes(HANDSHAKE_NONCE_BYTES);
    const deviceKeyId = input.deviceKeyId ?? generateDeviceKeyId();
    if (deviceKeyId.byteLength !== E2EE_DEVICE_KEY_ID_BYTES) {
      throw new E2eeError("invalid_format", "Device key ID must be 16 bytes.");
    }

    const x25519Secret = x25519SharedSecret(serverKeyPair.privateKey, clientEphemeralPub);
    const { cipherText: kemCiphertext, sharedSecret: mlKemSecret } =
      mlKem768Encapsulate(clientKemPub);
    try {
      const transcriptHash = computeTranscriptHashV2({
        environmentId: input.environmentId,
        clientEphemeralPub,
        clientKemPub,
        clientNonce,
        serverEphemeralPub: serverKeyPair.publicKey,
        kemCiphertext,
        serverNonce,
        deviceKeyId,
      });
      const deviceKey = deriveDeviceRootKeyV2({
        x25519Secret,
        mlKemSecret,
        pairingSecret: input.pairingSecret,
        clientNonce,
        serverNonce,
        environmentId: input.environmentId,
        transcriptHash,
      });
      const serverProof = computeServerProofV2(deviceKey, transcriptHash);
      const deviceKeyIdB64u = toBase64Url(deviceKeyId);

      return {
        response: {
          version: "v2-pq",
          serverEphemeralPub: toBase64Url(serverKeyPair.publicKey),
          kemCiphertext: toBase64Url(kemCiphertext),
          serverNonce: toBase64Url(serverNonce),
          deviceKeyId: deviceKeyIdB64u,
          serverProof: toBase64Url(serverProof),
        },
        derived: {
          suite: "v2-pq",
          cipherSuite: formatE2eeCipherSuite("v2-pq"),
          deviceKeyId,
          deviceKeyIdB64u,
          deviceKey,
        },
      };
    } finally {
      serverKeyPair.privateKey.fill(0);
      x25519Secret.fill(0);
      mlKemSecret.fill(0);
    }
  }

  if (input.requirePostQuantum === true || !supported.includes("v1")) {
    throw new E2eeError("invalid_version", "Server requires post-quantum E2EE handshake (v2-pq).");
  }

  const expectedClientProof = computeClientProof(
    input.pairingSecret,
    input.environmentId,
    clientEphemeralPub,
    clientNonce,
  );
  if (!equalBytes(clientProof, expectedClientProof)) {
    throw new E2eeError("auth_failed", "Client handshake proof verification failed.");
  }

  const serverKeyPair = generateX25519KeyPair();
  const serverNonce = randomBytes(HANDSHAKE_NONCE_BYTES);
  const deviceKeyId = input.deviceKeyId ?? generateDeviceKeyId();
  if (deviceKeyId.byteLength !== E2EE_DEVICE_KEY_ID_BYTES) {
    throw new E2eeError("invalid_format", "Device key ID must be 16 bytes.");
  }

  const sharedSecret = x25519SharedSecret(serverKeyPair.privateKey, clientEphemeralPub);
  try {
    const deviceKey = deriveDeviceRootKey({
      sharedSecret,
      pairingSecret: input.pairingSecret,
      clientNonce,
      serverNonce,
      environmentId: input.environmentId,
    });
    const serverProof = computeServerProof({
      deviceKey,
      environmentId: input.environmentId,
      clientEphemeralPub,
      clientNonce,
      serverEphemeralPub: serverKeyPair.publicKey,
      serverNonce,
      deviceKeyId,
    });
    const deviceKeyIdB64u = toBase64Url(deviceKeyId);

    return {
      response: {
        serverEphemeralPub: toBase64Url(serverKeyPair.publicKey),
        serverNonce: toBase64Url(serverNonce),
        deviceKeyId: deviceKeyIdB64u,
        serverProof: toBase64Url(serverProof),
      },
      derived: {
        suite: "v1",
        cipherSuite: formatE2eeCipherSuite("v1"),
        deviceKeyId,
        deviceKeyIdB64u,
        deviceKey,
      },
    };
  } finally {
    serverKeyPair.privateKey.fill(0);
    sharedSecret.fill(0);
  }
};

export const finishClientHandshake = (input: {
  readonly state: ClientHandshakeState;
  readonly response: E2eeHandshakeResponse;
  readonly requirePostQuantum?: boolean;
}): DerivedDeviceKey => {
  const resVersion = input.response.version;
  if (
    resVersion !== undefined &&
    !(E2EE_HANDSHAKE_SUITES as ReadonlyArray<string>).includes(resVersion)
  ) {
    throw new E2eeError(
      "invalid_version",
      `Unsupported E2EE handshake response version: ${String(resVersion)}`,
    );
  }

  const serverEphemeralPub = fromBase64Url(input.response.serverEphemeralPub);
  const serverNonce = fromBase64Url(input.response.serverNonce);
  const deviceKeyId = fromBase64Url(input.response.deviceKeyId);
  const serverProof = fromBase64Url(input.response.serverProof);
  if (
    serverEphemeralPub.byteLength !== 32 ||
    serverNonce.byteLength !== HANDSHAKE_NONCE_BYTES ||
    deviceKeyId.byteLength !== E2EE_DEVICE_KEY_ID_BYTES ||
    serverProof.byteLength !== 32
  ) {
    throw new E2eeError("invalid_format", "Malformed server handshake fields.");
  }

  if (resVersion === "v2-pq") {
    if (
      input.state.requestedSuite !== "v2-pq" ||
      input.state.clientKemPriv === undefined ||
      input.state.clientKemPub === undefined ||
      typeof input.response.kemCiphertext !== "string"
    ) {
      throw new E2eeError("invalid_format", "Malformed v2-pq server handshake response.");
    }
    const kemCiphertext = fromBase64Url(input.response.kemCiphertext);
    if (kemCiphertext.byteLength !== E2EE_MLKEM768_CIPHERTEXT_BYTES) {
      throw new E2eeError("invalid_format", "Invalid ML-KEM-768 ciphertext length.");
    }

    const x25519Secret = x25519SharedSecret(input.state.clientEphemeralPriv, serverEphemeralPub);
    const mlKemSecret = mlKem768Decapsulate(kemCiphertext, input.state.clientKemPriv);
    if (mlKemSecret.byteLength !== E2EE_MLKEM768_SHARED_SECRET_BYTES) {
      throw new E2eeError("invalid_format", "Invalid ML-KEM-768 shared secret length.");
    }
    try {
      const transcriptHash = computeTranscriptHashV2({
        environmentId: input.state.environmentId,
        clientEphemeralPub: input.state.clientEphemeralPub,
        clientKemPub: input.state.clientKemPub,
        clientNonce: input.state.clientNonce,
        serverEphemeralPub,
        kemCiphertext,
        serverNonce,
        deviceKeyId,
      });
      const deviceKey = deriveDeviceRootKeyV2({
        x25519Secret,
        mlKemSecret,
        pairingSecret: input.state.pairingSecret,
        clientNonce: input.state.clientNonce,
        serverNonce,
        environmentId: input.state.environmentId,
        transcriptHash,
      });
      const expectedServerProof = computeServerProofV2(deviceKey, transcriptHash);
      if (!equalBytes(serverProof, expectedServerProof)) {
        throw new E2eeError("auth_failed", "Server v2-pq handshake proof verification failed.");
      }

      input.state.pairingSecret.fill(0);
      input.state.clientEphemeralPriv.fill(0);
      input.state.clientKemPriv.fill(0);

      return {
        suite: "v2-pq",
        cipherSuite: formatE2eeCipherSuite("v2-pq"),
        deviceKeyId,
        deviceKeyIdB64u: toBase64Url(deviceKeyId),
        deviceKey,
      };
    } finally {
      x25519Secret.fill(0);
      mlKemSecret.fill(0);
    }
  }

  if (input.response.kemCiphertext !== undefined) {
    throw new E2eeError("invalid_format", "Unexpected ML-KEM ciphertext in v1 handshake response.");
  }
  if (input.requirePostQuantum === true) {
    throw new E2eeError("invalid_version", "Server did not negotiate post-quantum E2EE (v2-pq).");
  }

  const sharedSecret = x25519SharedSecret(input.state.clientEphemeralPriv, serverEphemeralPub);
  try {
    const deviceKey = deriveDeviceRootKey({
      sharedSecret,
      pairingSecret: input.state.pairingSecret,
      clientNonce: input.state.clientNonce,
      serverNonce,
      environmentId: input.state.environmentId,
    });
    const expectedServerProof = computeServerProof({
      deviceKey,
      environmentId: input.state.environmentId,
      clientEphemeralPub: input.state.clientEphemeralPub,
      clientNonce: input.state.clientNonce,
      serverEphemeralPub,
      serverNonce,
      deviceKeyId,
    });
    if (!equalBytes(serverProof, expectedServerProof)) {
      throw new E2eeError("auth_failed", "Server handshake proof verification failed.");
    }

    input.state.pairingSecret.fill(0);
    input.state.clientEphemeralPriv.fill(0);
    input.state.clientKemPriv?.fill(0);

    return {
      suite: "v1",
      cipherSuite: formatE2eeCipherSuite("v1"),
      deviceKeyId,
      deviceKeyIdB64u: toBase64Url(deviceKeyId),
      deviceKey,
    };
  } finally {
    sharedSecret.fill(0);
  }
};

export interface DerivedWsSessionKeys {
  readonly clientToServerKey: Uint8Array;
  readonly serverToClientKey: Uint8Array;
  readonly connIdHash: Uint8Array;
}

export const deriveWsSessionKeys = (input: {
  readonly deviceKey: Uint8Array;
  readonly deviceKeyId: Uint8Array;
  readonly environmentId: string;
  readonly connNonce: Uint8Array;
}): DerivedWsSessionKeys => {
  if (input.deviceKey.byteLength !== E2EE_AES_KEY_BYTES) {
    throw new E2eeError("invalid_format", "Device key must be 32 bytes.");
  }
  if (input.deviceKeyId.byteLength !== E2EE_DEVICE_KEY_ID_BYTES) {
    throw new E2eeError("invalid_format", "Device key ID must be 16 bytes.");
  }
  if (input.connNonce.byteLength !== E2EE_CONN_NONCE_BYTES) {
    throw new E2eeError("invalid_format", "Connection nonce must be 16 bytes.");
  }
  const okm = hkdfSha256(
    input.deviceKey,
    input.connNonce,
    `${WS_SESSION_INFO_PREFIX}${toBase64Url(input.deviceKeyId)}|${input.environmentId}`,
    E2EE_AES_KEY_BYTES * 2,
  );
  const connIdHash = sha256(
    concatBytes(input.deviceKeyId, input.connNonce, utf8ToBytes(input.environmentId)),
  ).slice(0, E2EE_CONN_ID_HASH_BYTES);
  return {
    clientToServerKey: okm.slice(0, E2EE_AES_KEY_BYTES),
    serverToClientKey: okm.slice(E2EE_AES_KEY_BYTES, E2EE_AES_KEY_BYTES * 2),
    connIdHash,
  };
};

export interface DerivedHttpRequestKeys {
  readonly requestKey: Uint8Array;
  readonly responseKey: Uint8Array;
}

export const deriveHttpRequestKeys = (input: {
  readonly deviceKey: Uint8Array;
  readonly deviceKeyId: Uint8Array;
  readonly environmentId: string;
  readonly reqNonce: Uint8Array;
}): DerivedHttpRequestKeys => {
  if (input.deviceKey.byteLength !== E2EE_AES_KEY_BYTES) {
    throw new E2eeError("invalid_format", "Device key must be 32 bytes.");
  }
  if (input.deviceKeyId.byteLength !== E2EE_DEVICE_KEY_ID_BYTES) {
    throw new E2eeError("invalid_format", "Device key ID must be 16 bytes.");
  }
  if (input.reqNonce.byteLength !== E2EE_REQ_NONCE_BYTES) {
    throw new E2eeError("invalid_format", "Request nonce must be 16 bytes.");
  }
  const okm = hkdfSha256(
    input.deviceKey,
    input.reqNonce,
    `${HTTP_REQUEST_INFO_PREFIX}${toBase64Url(input.deviceKeyId)}|${input.environmentId}`,
    E2EE_AES_KEY_BYTES * 2,
  );
  return {
    requestKey: okm.slice(0, E2EE_AES_KEY_BYTES),
    responseKey: okm.slice(E2EE_AES_KEY_BYTES, E2EE_AES_KEY_BYTES * 2),
  };
};
