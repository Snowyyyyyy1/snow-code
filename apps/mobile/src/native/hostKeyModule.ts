export interface HostKeyForwarder {
  readonly forwarderOrigin: string;
  readonly token: string;
}

export interface HostKeyModule {
  trust(origin: string, pin: string): Promise<HostKeyForwarder & { readonly mismatch: boolean }>;
  hasMismatch(origin: string): boolean;
  /** Optional on older native builds: whether the origin has a pin in the native registry. */
  isPinned?(origin: string): boolean;
  /** Optional on older native builds: the live forwarder of a pinned origin, when one runs. */
  forwarder?(origin: string): HostKeyForwarder | null;
}

export const hostKeyModule: HostKeyModule | null = null;
