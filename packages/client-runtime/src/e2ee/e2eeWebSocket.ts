/**
 * [INPUT]: depends on the socket gateway codec and socket key from @t3tools/shared/e2ee, and on the DOM WebSocket, EventTarget, MessageEvent and CloseEvent.
 * [OUTPUT]: provides E2eeWebSocket and the BrowserWebSocket surface it implements.
 * [POS]: the client end of the server's socket gateway. It stands in for `new WebSocket(url)` where a route was built for plaintext but the connection is end-to-end encrypted, so stream clients keep their WebSocket code.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
import { randomBytes, type E2eeAead } from "@t3tools/shared/e2ee/crypto";
import {
  E2eeWsChannel,
  GatewayMessage,
  decodeGatewayMessage,
  encodeGatewayMessage,
  encodeWsInitFrame,
} from "@t3tools/shared/e2ee/frames";
import { deriveWsSessionKeys, socketDeviceKey } from "@t3tools/shared/e2ee/handshake";
import {
  E2EE_CONN_NONCE_BYTES,
  E2EE_SOCKET_PATH,
  bytesToUtf8,
} from "@t3tools/shared/e2ee/protocol";

export interface E2eeWebSocketKey {
  readonly environmentId: string;
  readonly deviceKeyId: Uint8Array;
  readonly deviceKey: Uint8Array;
}

const toBytes = (data: ArrayBufferLike | ArrayBufferView): Uint8Array =>
  ArrayBuffer.isView(data)
    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    : new Uint8Array(data);

/** The WebSocket every browser has. React Native's global type adds `ping`, which no browser context offers. */
export type BrowserWebSocket = Omit<WebSocket, "ping">;

// Native shells (Nitro has no EventTarget) import this module through shared state but never open
// the socket; a class extending a missing global would throw as the module loads.
function MissingEventTarget(): never {
  throw new TypeError("E2eeWebSocket needs a runtime with EventTarget.");
}
const EventTargetBase =
  typeof EventTarget === "function"
    ? EventTarget
    : (MissingEventTarget as unknown as typeof EventTarget);

/**
 * A WebSocket to `url` carried inside the encrypted gateway socket on the same origin. It opens
 * when the route accepts the upgrade; a refused upgrade fires `error` and a 1006 `close`, as a
 * refused plain WebSocket does.
 */
export class E2eeWebSocket extends EventTargetBase implements BrowserWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readonly url: string;
  readonly protocol = "";
  readonly extensions = "";
  binaryType: "blob" | "arraybuffer" = "blob";
  readyState: 0 | 1 | 2 | 3 = E2eeWebSocket.CONNECTING;
  bufferedAmount = 0;

  onopen: ((this: BrowserWebSocket, event: Event) => unknown) | null = null;
  onmessage: ((this: BrowserWebSocket, event: MessageEvent) => unknown) | null = null;
  onerror: ((this: BrowserWebSocket, event: Event) => unknown) | null = null;
  onclose: ((this: BrowserWebSocket, event: CloseEvent) => unknown) | null = null;

  private readonly outer: WebSocket;
  private readonly channel: E2eeWsChannel;
  private opened = false;
  private closeInfo: { readonly code: number; readonly reason: string } | null = null;
  private sending: Promise<void> = Promise.resolve();
  // Messages decrypt in arrival order, and the close waits for those before it.
  private receiving: Promise<void> = Promise.resolve();

  constructor(url: string, key: E2eeWebSocketKey, aead?: E2eeAead) {
    super();
    this.url = url;
    const target = new URL(url);
    const gateway = new URL(E2EE_SOCKET_PATH, target);
    gateway.protocol = target.protocol === "wss:" || target.protocol === "https:" ? "wss:" : "ws:";
    const session = {
      deviceKey: socketDeviceKey(key.deviceKey),
      deviceKeyId: key.deviceKeyId,
      environmentId: key.environmentId,
      connNonce: randomBytes(E2EE_CONN_NONCE_BYTES),
    };
    this.channel = new E2eeWsChannel({
      role: "client",
      ...deriveWsSessionKeys(session),
      ...(aead ? { aead } : {}),
    });
    const outer = new WebSocket(gateway.toString());
    outer.binaryType = "arraybuffer";
    this.outer = outer;
    const open = encodeGatewayMessage(
      GatewayMessage.Open,
      JSON.stringify({ path: target.pathname + target.search }),
    );
    outer.addEventListener("open", () => {
      outer.send(new Uint8Array(encodeWsInitFrame(session)));
      this.queueSend(open);
    });
    outer.addEventListener("message", (event) => {
      const data = event.data;
      this.receiving = this.receiving
        .then(async () => {
          if (!(data instanceof ArrayBuffer)) return outer.close();
          this.receive((await this.channel.open(new Uint8Array(data))).plaintext);
        })
        .catch(() => outer.close());
    });
    outer.addEventListener("close", (event) => {
      this.receiving = this.receiving.then(() => this.finish(event));
    });
  }

  private receive(plaintext: Uint8Array) {
    const message = decodeGatewayMessage(plaintext);
    switch (message.kind) {
      case GatewayMessage.Ready:
        // close() before Ready leaves the socket closing; it never opens.
        if (this.readyState !== E2eeWebSocket.CONNECTING) return;
        this.opened = true;
        this.readyState = E2eeWebSocket.OPEN;
        return this.emit(new Event("open"));
      case GatewayMessage.Text:
        return this.emit(new MessageEvent("message", { data: bytesToUtf8(message.payload) }));
      case GatewayMessage.Binary: {
        const bytes = message.payload.slice();
        const data = this.binaryType === "arraybuffer" ? bytes.buffer : new Blob([bytes]);
        return this.emit(new MessageEvent("message", { data }));
      }
      case GatewayMessage.Close:
        this.closeInfo = JSON.parse(bytesToUtf8(message.payload)) as {
          readonly code: number;
          readonly reason: string;
        };
        return;
      default:
        return this.outer.close();
    }
  }

  private finish(event: CloseEvent) {
    if (this.readyState === E2eeWebSocket.CLOSED) return;
    this.readyState = E2eeWebSocket.CLOSED;
    if (!this.opened) {
      this.emit(new Event("error"));
      return this.emit(new CloseEvent("close", { code: 1006, reason: "", wasClean: false }));
    }
    const code = this.closeInfo?.code ?? (event.wasClean ? event.code : 1006);
    this.emit(
      new CloseEvent("close", {
        code,
        reason: this.closeInfo?.reason ?? "",
        wasClean: this.closeInfo !== null || event.wasClean,
      }),
    );
  }

  private emit(event: Event) {
    const handler = (
      {
        open: this.onopen,
        message: this.onmessage,
        error: this.onerror,
        close: this.onclose,
      } as Record<string, ((this: BrowserWebSocket, event: never) => unknown) | null>
    )[event.type];
    // As with listeners, a throwing handler is reported and the socket keeps delivering.
    try {
      handler?.call(this, event as never);
    } catch (error) {
      queueMicrotask(() => {
        throw error;
      });
    }
    this.dispatchEvent(event);
  }

  private queueSend(plaintext: Uint8Array | Promise<Uint8Array>) {
    this.sending = this.sending
      .then(async () => {
        const bytes = await plaintext;
        this.bufferedAmount += bytes.byteLength;
        const sealed = await this.channel.seal(bytes);
        this.bufferedAmount -= bytes.byteLength;
        if (this.outer.readyState === WebSocket.OPEN) this.outer.send(new Uint8Array(sealed));
      })
      .catch(() => this.outer.close());
  }

  send(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (this.readyState === E2eeWebSocket.CONNECTING) {
      throw new DOMException("WebSocket is still connecting.", "InvalidStateError");
    }
    if (this.readyState !== E2eeWebSocket.OPEN) return;
    if (typeof data === "string") {
      return this.queueSend(encodeGatewayMessage(GatewayMessage.Text, data));
    }
    if (data instanceof Blob) {
      return this.queueSend(
        data
          .arrayBuffer()
          .then((buffer) => encodeGatewayMessage(GatewayMessage.Binary, new Uint8Array(buffer))),
      );
    }
    this.queueSend(encodeGatewayMessage(GatewayMessage.Binary, toBytes(data)));
  }

  close(code?: number, reason?: string): void {
    if (this.readyState === E2eeWebSocket.CLOSING || this.readyState === E2eeWebSocket.CLOSED) {
      return;
    }
    const wasOpen = this.readyState === E2eeWebSocket.OPEN;
    this.readyState = E2eeWebSocket.CLOSING;
    if (!wasOpen) return this.outer.close();
    this.closeInfo = { code: code ?? 1000, reason: reason ?? "" };
    this.queueSend(encodeGatewayMessage(GatewayMessage.Close, JSON.stringify(this.closeInfo)));
    this.sending = this.sending.then(() => this.outer.close(1000));
  }
}
