// oxlint-disable effecttsgo/node-builtin-import -- APNs speaks only HTTP/2; the gateway is a plain Node program.
import * as NodeHttp2 from "node:http2";

import { parseApnsReason, type ApnsAlertRequest, type ApnsResponse } from "./apns.ts";

const APNS_REQUEST_TIMEOUT_MS = 10_000;

export interface ApnsClient {
  /** Rejects when APNs could not be reached or did not answer in time. */
  readonly send: (origin: string, request: ApnsAlertRequest) => Promise<ApnsResponse>;
  readonly close: () => void;
}

/** One HTTP/2 connection per APNs origin, as Apple asks, reopened after it closes or fails. */
export function createApnsClient(): ApnsClient {
  const sessions = new Map<string, NodeHttp2.ClientHttp2Session>();

  const sessionFor = (origin: string): NodeHttp2.ClientHttp2Session => {
    const existing = sessions.get(origin);
    if (existing && !existing.closed && !existing.destroyed) return existing;
    const session = NodeHttp2.connect(origin);
    const forget = () => {
      if (sessions.get(origin) === session) sessions.delete(origin);
    };
    session.on("error", forget);
    session.on("goaway", forget);
    session.on("close", forget);
    sessions.set(origin, session);
    return session;
  };

  const send = (origin: string, request: ApnsAlertRequest) =>
    new Promise<ApnsResponse>((resolve, reject) => {
      const stream = sessionFor(origin).request({
        ":method": "POST",
        ":path": request.path,
        ...request.headers,
      });
      let status = 0;
      const chunks: Array<Buffer> = [];
      stream.setTimeout(APNS_REQUEST_TIMEOUT_MS, () => {
        stream.close(NodeHttp2.constants.NGHTTP2_CANCEL);
        reject(new Error(`APNs at ${origin} did not answer in time`));
      });
      stream.on("response", (headers) => {
        status = Number(headers[":status"] ?? 0);
      });
      stream.on("data", (chunk: Buffer) => chunks.push(chunk));
      stream.on("error", reject);
      stream.on("end", () =>
        resolve({ status, reason: parseApnsReason(Buffer.concat(chunks).toString("utf8")) }),
      );
      stream.end(request.body);
    });

  return {
    send,
    close: () => {
      for (const session of sessions.values()) session.close();
      sessions.clear();
    },
  };
}
