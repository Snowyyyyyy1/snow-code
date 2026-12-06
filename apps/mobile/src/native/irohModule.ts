/** The T3Iroh native module: loopback forwarders to paired hosts over iroh QUIC. */
export interface IrohModule {
  /** False when this build does not include the library. */
  isAvailable(): boolean;
  /** Binds a forwarder and starts dialing. Answers JSON `{"id","port"}` or `{"error"}`. */
  start(config: string): Promise<string>;
  warm(id: number): void;
  /** JSON `{"connected","direct","rttMs","stopped"}`. */
  state(id: number): string;
  stop(id: number): void;
  /** The system HTTP proxy as `http://host:port`, or null. */
  systemProxy(): string | null;
}

export const irohModule: IrohModule | null = null;
