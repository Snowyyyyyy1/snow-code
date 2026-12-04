/**
 * [INPUT]: The Expo T3HostKey module on native platforms.
 * [OUTPUT]: The module contract and the unavailable-module fallback.
 * [POS]: Platform boundary for host-key pinning in Node and native clients.
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */
export interface HostKeyForwarder {
  readonly forwarderOrigin: string;
  readonly token: string;
}

export interface HostKeyModule {
  trust(origin: string, pin: string): Promise<HostKeyForwarder & { readonly mismatch: boolean }>;
  hasMismatch(origin: string): boolean;
}

export const hostKeyModule: HostKeyModule | null = null;
