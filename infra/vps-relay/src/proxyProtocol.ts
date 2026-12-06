import * as NodeNet from "node:net";

const MAX_LINE_BYTES = 107;
const LINE = /^PROXY (TCP4|TCP6) (\S+) (\S+) (\d{1,5}) (\d{1,5})$/;

export type ProxyHeaderState =
  | { readonly _tag: "Incomplete" }
  /** `address` is the client's, or null for `PROXY UNKNOWN`. `length` counts the bytes the line used. */
  | { readonly _tag: "Complete"; readonly address: string | null; readonly length: number }
  | { readonly _tag: "Invalid" };

/**
 * Reads a PROXY protocol v1 line from the start of `bytes`. A front proxy such as nginx `stream`
 * sends it first so the relay can tell clients apart. Version 2 is not supported and reads as invalid.
 */
export const readProxyHeader = (bytes: Buffer): ProxyHeaderState => {
  const end = bytes.subarray(0, MAX_LINE_BYTES).indexOf("\r\n");
  if (end < 0) {
    const prefix = bytes.subarray(0, Math.min(bytes.length, 6)).toString("latin1");
    return bytes.length >= MAX_LINE_BYTES || !"PROXY ".startsWith(prefix)
      ? { _tag: "Invalid" }
      : { _tag: "Incomplete" };
  }
  const line = bytes.subarray(0, end).toString("latin1");
  const length = end + 2;
  if (line === "PROXY UNKNOWN" || line.startsWith("PROXY UNKNOWN ")) {
    return { _tag: "Complete", address: null, length };
  }
  const match = LINE.exec(line);
  if (!match) return { _tag: "Invalid" };
  const [, family, source, destination] = match;
  const version = family === "TCP4" ? 4 : 6;
  return NodeNet.isIP(source!) === version && NodeNet.isIP(destination!) === version
    ? { _tag: "Complete", address: source!, length }
    : { _tag: "Invalid" };
};
