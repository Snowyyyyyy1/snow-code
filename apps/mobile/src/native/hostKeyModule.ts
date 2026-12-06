export interface HostKeyForwarder {
  readonly forwarderOrigin: string;
  readonly token: string;
}

export interface HostKeyForwarderChangedEvent extends HostKeyForwarder {
  readonly origin: string;
}

export interface HostKeyModule {
  trust(origin: string, pin: string): Promise<HostKeyForwarder & { readonly mismatch: boolean }>;
  hasMismatch(origin: string): boolean;
  /** Optional on older native builds: whether the origin has a pin in the native registry. */
  isPinned?(origin: string): boolean;
  /** Optional on older native builds: the live forwarder of a pinned origin, when one runs. */
  forwarder?(origin: string): HostKeyForwarder | null;
  /** Optional on older native builds: restarts a dropped listener for a pinned origin. */
  ensureForwarder?(origin: string): Promise<HostKeyForwarder | null>;
  /** Optional on older native builds: notifies JS when a listener rebinds to a new port. */
  addListener?(
    event: "forwarderChanged",
    listener: (event: HostKeyForwarderChangedEvent) => void,
  ): { remove(): void };
}

export const hostKeyModule: HostKeyModule | null = null;
