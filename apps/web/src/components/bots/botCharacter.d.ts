// The character renderer slot resolves to packages/bot-character/src/web.ts.
// The web adapter stays behind this platform-specific contract.
declare module "@t3tools/bot-character" {
  import type {
    BotCharacterColor,
    BotCharacterFrame,
    BotCharacterOption,
  } from "@t3tools/client-runtime/bot-activity";

  export interface BotCharacterHandle {
    update(frame: BotCharacterFrame): void;
    destroy(): void;
  }

  export interface BotCharacterRenderer {
    readonly shapes: ReadonlyArray<BotCharacterOption>;
    readonly colors: ReadonlyArray<BotCharacterColor>;
    /** Owns `host`'s children until `destroy`. An idle character must not repaint every frame. */
    mount(host: HTMLElement, frame: BotCharacterFrame): BotCharacterHandle;
  }

  export const characterRenderer: BotCharacterRenderer | null;
}
