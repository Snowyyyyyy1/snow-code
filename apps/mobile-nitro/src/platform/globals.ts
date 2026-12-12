// Must load before any module that touches these globals. Nitro UI's runtime has no `crypto`,
// `FormData` or `Response`.
// Installs fetch and the other runtime globals; release builds do it only on this import.
import "nitro-ui-runtime";
import { bytesToUtf8, concatBytes, utf8ToBytes } from "@t3tools/shared/e2ee/protocol";
import { randomUUID, t3Platform } from "./native.ts";
import { markPerf, markStartupPhase, setStartupTraceSink } from "./startupTrace.ts";

setStartupTraceSink(t3Platform());
markPerf("js-start");
markStartupPhase("JavaScript globals installing");

/**
 * Nitro UI's fetch, captured before anything else loads. The dev bundle is one unwrapped
 * script, so effect/http's top-level `fetch` export becomes `globalThis.fetch` when it loads.
 */
export const platformFetch: typeof globalThis.fetch = globalThis.fetch;

function getRandomValues<T extends ArrayBufferView | null>(array: T): T {
  if (array === null) return array;
  const random = new Uint8Array(t3Platform().randomBytes(array.byteLength));
  new Uint8Array(array.buffer, array.byteOffset, array.byteLength).set(random);
  return array;
}

// The web and Node accept a missing id in clearTimeout/clearInterval; Nitro UI's timers throw,
// and shared client-runtime code clears timers it may never have set.
const nitroClearTimeout = globalThis.clearTimeout;
const nitroClearInterval = globalThis.clearInterval;
globalThis.clearTimeout = ((id?: Parameters<typeof clearTimeout>[0]) => {
  if (id !== undefined && id !== null) nitroClearTimeout(id);
}) as typeof clearTimeout;
globalThis.clearInterval = ((id?: Parameters<typeof clearInterval>[0]) => {
  if (id !== undefined && id !== null) nitroClearInterval(id);
}) as typeof clearInterval;

// Hermes here declares `crypto` as a non-configurable global holding undefined, so assign it.
if (globalThis.crypto === undefined) {
  (globalThis as { crypto: unknown }).crypto = { getRandomValues, randomUUID };
  if (globalThis.crypto === undefined) throw new Error("Could not install globalThis.crypto");
}

type FormDataValue = string | Blob;

/** String fields and blobs, enough for Effect's HttpApiClient checks and Nitro's multipart bodies. */
class NitroFormData {
  readonly #entries: Array<[string, FormDataValue]> = [];
  append(name: string, value: FormDataValue): void {
    this.#entries.push([name, value]);
  }
  set(name: string, value: FormDataValue): void {
    this.delete(name);
    this.append(name, value);
  }
  delete(name: string): void {
    for (let index = this.#entries.length - 1; index >= 0; index--) {
      if (this.#entries[index]![0] === name) this.#entries.splice(index, 1);
    }
  }
  get(name: string): FormDataValue | null {
    return this.#entries.find(([key]) => key === name)?.[1] ?? null;
  }
  getAll(name: string): Array<FormDataValue> {
    return this.#entries.filter(([key]) => key === name).map(([, value]) => value);
  }
  has(name: string): boolean {
    return this.#entries.some(([key]) => key === name);
  }
  forEach(callback: (value: FormDataValue, name: string, parent: NitroFormData) => void): void {
    for (const [name, value] of this.#entries) callback(value, name, this);
  }
  *entries(): IterableIterator<[string, FormDataValue]> {
    yield* this.#entries;
  }
  [Symbol.iterator]() {
    return this.entries();
  }
}

if (typeof globalThis.FormData === "undefined") {
  (globalThis as { FormData: unknown }).FormData = NitroFormData;
}

type NitroResponseBody = ReadableStream<Uint8Array> | ArrayBuffer | ArrayBufferView | string | null;

function toBodyStream(body: NitroResponseBody | undefined): ReadableStream<Uint8Array> | null {
  if (body === undefined || body === null) return null;
  if (body instanceof ReadableStream) return body;
  const bytes =
    typeof body === "string"
      ? utf8ToBytes(body)
      : body instanceof ArrayBuffer
        ? new Uint8Array(body)
        : ArrayBuffer.isView(body)
          ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
          : undefined;
  if (bytes === undefined) throw new TypeError("This Response body type is not supported here.");
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

/** Responses shared code builds itself, such as the decrypted reply of the E2EE fetch. */
class NitroResponse {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  readonly type = "default";
  readonly url = "";
  readonly redirected = false;
  #body: ReadableStream<Uint8Array> | null;
  #used = false;

  constructor(body?: NitroResponseBody, init?: ResponseInit) {
    this.status = init?.status ?? 200;
    this.statusText = init?.statusText ?? "";
    this.headers = new Headers(init?.headers);
    this.#body = toBodyStream(body);
    if (typeof body === "string" && !this.headers.has("content-type")) {
      this.headers.set("content-type", "text/plain;charset=UTF-8");
    }
  }
  get ok(): boolean {
    return this.status >= 200 && this.status < 300;
  }
  get body(): ReadableStream<Uint8Array> | null {
    return this.#body;
  }
  get bodyUsed(): boolean {
    return this.#used || (this.#body?.locked ?? false);
  }
  async #read(): Promise<Uint8Array> {
    if (this.bodyUsed) throw new TypeError("Response body has already been consumed.");
    this.#used = true;
    if (this.#body === null) return new Uint8Array(0);
    const reader = this.#body.getReader();
    const chunks: Array<Uint8Array> = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return concatBytes(...chunks);
      chunks.push(value);
    }
  }
  async arrayBuffer(): Promise<ArrayBuffer> {
    // #read always returns a fresh array that spans its whole buffer.
    return (await this.#read()).buffer as ArrayBuffer;
  }
  async text(): Promise<string> {
    return bytesToUtf8(await this.#read());
  }
  async json(): Promise<unknown> {
    return JSON.parse(await this.text());
  }
  clone(): NitroResponse {
    if (this.bodyUsed) throw new TypeError("Response body has already been consumed.");
    const [mine, theirs] = this.#body?.tee() ?? [null, null];
    this.#body = mine;
    return new NitroResponse(theirs, this);
  }
}

if (typeof globalThis.Response === "undefined") {
  (globalThis as { Response: unknown }).Response = NitroResponse;
}
