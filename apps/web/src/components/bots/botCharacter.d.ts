// The character renderer slot. A checkout that holds `private/character/web.ts` builds with it;
// every other build gets `characterStub.ts` (see apps/web/vite/botCharacter.ts).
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
