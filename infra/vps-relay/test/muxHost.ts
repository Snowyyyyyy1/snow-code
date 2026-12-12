// oxlint-disable effecttsgo/node-builtin-import -- a stand-in host that speaks the mux transport over real sockets.
import * as NodeStream from "node:stream";

import {
  VPS_RELAY_MUX_PROTOCOL,
  VPS_RELAY_STREAM_PATH,
  VpsRelayStreamAssignment,
} from "@t3tools/contracts";
import { MuxSession, type MuxCloseReason, type MuxLimits } from "@t3tools/shared/relayMux";
import * as Schema from "effect/Schema";

import { FakeHost, Watch, agentUpgrade, relayAuthorization, type Identity } from "./harness.ts";

const decodeAssignment = Schema.decodeUnknownSync(Schema.fromJsonString(VpsRelayStreamAssignment));

/** Like {@link FakeHost}, but it keeps mux links in place of the control socket and the stream pool. */
export class FakeMuxHost extends FakeHost {
  /** Notified whenever a link, a stream or a drain changes, so a test can await its condition. */
  readonly changes = new Watch();
  readonly sessions = new Set<MuxSession>();
  readonly closes: Array<MuxCloseReason> = [];
  drains = 0;
  /** PINGs the relay has answered, over every link. */
  pongs = 0;
  readonly #sockets = new Set<NodeStream.Duplex>();
  readonly #port: number;
  readonly #secret: string;
  readonly #linkCount: number;
  readonly #limits: Partial<MuxLimits>;

  constructor(
    identity: Identity,
    port: number,
    secret: string,
    options: { readonly links?: number; readonly limits?: Partial<MuxLimits> } = {},
  ) {
    super(identity, port, secret);
    this.#port = port;
    this.#secret = secret;
    this.#linkCount = options.links ?? 1;
    this.#limits = options.limits ?? {};
  }

  override async connect(): Promise<void> {
    for (let index = 0; index < this.#linkCount; index++) await this.dial();
  }

  async dial(): Promise<MuxSession> {
    const answer = await agentUpgrade(
      this.#port,
      VPS_RELAY_STREAM_PATH,
      relayAuthorization(this.#secret),
      VPS_RELAY_MUX_PROTOCOL,
    );
    if (answer.status !== 101 || !("socket" in answer)) {
      throw new Error(`mux refused with ${answer.status}`);
    }
    const { socket } = answer;
    this.#sockets.add(socket);
    const session = new MuxSession({
      socket,
      role: "host",
      limits: this.#limits,
      onStream: (stream, assignment) => {
        this.assignments.push(decodeAssignment(assignment.toString("utf8")));
        stream.once("close", this.changes.notify);
        this.serve(stream);
        this.changes.notify();
      },
      onRtt: () => {
        this.pongs += 1;
        this.changes.notify();
      },
      onHooksPending: (count) => this.notices.emit("hooks-pending", count),
      onDrain: () => {
        this.drains += 1;
        this.changes.notify();
      },
      onClose: (reason) => {
        this.sessions.delete(session);
        this.#sockets.delete(socket);
        this.closes.push(reason);
        this.changes.notify();
      },
    });
    this.sessions.add(session);
    return session;
  }

  /** Stops reading every link, as a host that lost power would: no PONG, no WINDOW_UPDATE. */
  freeze() {
    for (const socket of this.#sockets) socket.pause();
  }

  override close() {
    for (const session of this.sessions) session.close();
    super.close();
  }
}
