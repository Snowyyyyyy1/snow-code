// A TLS origin for the native forwarder tests. Serves the given key pair, answers
// `/hello` with the Host it saw, and echoes small text frames after a WebSocket upgrade.
// It answers a ping with a pong. `/ws-silent` upgrades and then never answers, like a host
// behind a dead path. Prints the bound port on stdout.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";

const [certPath, keyPath] = process.argv.slice(2);
const server = NodeHttps.createServer(
  { cert: NodeFS.readFileSync(certPath), key: NodeFS.readFileSync(keyPath), minVersion: "TLSv1.3" },
  (request, response) => {
    const body = `hello host=${request.headers.host} referer=${request.headers.referer ?? ""}`;
    response.writeHead(200, { "content-type": "text/plain", "content-length": body.length });
    response.end(body);
  },
);

server.on("upgrade", (request, socket) => {
  const accept = NodeCrypto.createHash("sha1")
    .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  if (request.url === "/ws-silent") {
    socket.on("data", () => {});
    return;
  }
  let pending = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    // Client frames here are masked, final and shorter than 126 bytes.
    while (pending.length >= 6 && pending.length >= 6 + (pending[1] & 0x7f)) {
      const length = pending[1] & 0x7f;
      const mask = pending.subarray(2, 6);
      const payload = Buffer.from(
        pending.subarray(6, 6 + length).map((byte, i) => byte ^ mask[i % 4]),
      );
      const opcode = pending[0] & 0x0f;
      pending = pending.subarray(6 + length);
      if (opcode === 0x8) return socket.end(Buffer.from([0x88, 0]));
      if (opcode === 0xa) continue;
      const reply = opcode === 0x9 ? 0xa : opcode;
      socket.write(Buffer.concat([Buffer.from([0x80 | reply, payload.length]), payload]));
    }
  });
});

server.listen(0, "127.0.0.1", () => console.log(server.address().port));
