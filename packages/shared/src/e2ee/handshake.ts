import {
  generateX25519KeyPair,
  hkdfSha256,
  hmacSha256,
  randomBytes,
  sha256,
  x25519SharedSecret,
} from "./crypto.ts";
import {
  E2EE_AES_KEY_BYTES,
  E2EE_CONN_ID_HASH_BYTES,
  E2EE_CONN_NONCE_BYTES,
  E2EE_DEVICE_KEY_ID_BYTES,
  E2EE_PAIRING_SECRET_BYTES,
  E2EE_REQ_NONCE_BYTES,
  E2eeError,
  concatBytes,
  equalBytes,
  fromBase64Url,
  toBase64Url,
  utf8ToBytes,
} from "./protocol.ts";

const CLIENT_PROOF_DOMAIN = utf8ToBytes("snow-e2ee-v1-c2s|");
const SERVER_PROOF_DOMAIN = utf8ToBytes("snow-e2ee-v1-s2c|");
const DEVICE_ROOT_INFO_PREFIX = "snow-e2ee-v1-device-root|";
const WS_SESSION_INFO_PREFIX = "snow-e2ee-v1-ws|";
const HTTP_REQUEST_INFO_PREFIX = "snow-e2ee-v1-http|";
const HANDSHAKE_NONCE_BYTES = 16;

export interface E2eeHandshakeRequest {
  readonly pairingToken: string;
  readonly clientEphemeralPub: string;
  readonly clientNonce: string;
  readonly clientProof: string;
}

export interface E2eeHandshakeResponse {
  readonly serverEphemeralPub: string;
  readonly serverNonce: string;
  readonly deviceKeyId: string;
  readonly serverProof: string;
}

export interface ClientHandshakeState {
  readonly environmentId: string;
  readonly pairingSecret: Uint8Array;
  readonly clientEphemeralPriv: Uint8Array;
  readonly clientEphemeralPub: Uint8Array;
  readonly clientNonce: Uint8Array;
}

export interface DerivedDeviceKey {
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

export const generatePairingSecret = (): Uint8Array => randomBytes(E2EE_PAIRING_SECRET_BYTES);

const generateDeviceKeyId = (): Uint8Array => randomBytes(E2EE_DEVICE_KEY_ID_BYTES);

export const createClientHandshake = (input: {
  readonly pairingToken: string;
  readonly pairingSecret: Uint8Array;
  readonly environmentId: string;
}): { readonly request: E2eeHandshakeRequest; readonly state: ClientHandshakeState } => {
  if (input.pairingSecret.byteLength !== E2EE_PAIRING_SECRET_BYTES) {
    throw new E2eeError("invalid_format", "Pairing secret must be 32 bytes.");
  }
  const keyPair = generateX25519KeyPair();
  const clientNonce = randomBytes(HANDSHAKE_NONCE_BYTES);
  const clientProof = computeClientProof(
    input.pairingSecret,
    input.environmentId,
    keyPair.publicKey,
    clientNonce,
  );
  return {
    request: {
      pairingToken: input.pairingToken,
      clientEphemeralPub: toBase64Url(keyPair.publicKey),
      clientNonce: toBase64Url(clientNonce),
      clientProof: toBase64Url(clientProof),
    },
    state: {
      environmentId: input.environmentId,
      pairingSecret: new Uint8Array(input.pairingSecret),
      clientEphemeralPriv: keyPair.privateKey,
      clientEphemeralPub: keyPair.publicKey,
      clientNonce,
    },
  };
};

export const respondServerHandshake = (input: {
  readonly request: E2eeHandshakeRequest;
  readonly pairingSecret: Uint8Array;
  readonly environmentId: string;
  readonly deviceKeyId?: Uint8Array;
}): {
  readonly response: E2eeHandshakeResponse;
  readonly derived: DerivedDeviceKey;
} => {
  if (input.pairingSecret.byteLength !== E2EE_PAIRING_SECRET_BYTES) {
    throw new E2eeError("invalid_format", "Pairing secret must be 32 bytes.");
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
      deviceKeyId,
      deviceKeyIdB64u,
      deviceKey,
    },
  };
};

export const finishClientHandshake = (input: {
  readonly state: ClientHandshakeState;
  readonly response: E2eeHandshakeResponse;
}): DerivedDeviceKey => {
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

  const sharedSecret = x25519SharedSecret(input.state.clientEphemeralPriv, serverEphemeralPub);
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

  // Clear one-time pairing secret from client state once device key is derived.
  input.state.pairingSecret.fill(0);

  return {
    deviceKeyId,
    deviceKeyIdB64u: toBase64Url(deviceKeyId),
    deviceKey,
  };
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
