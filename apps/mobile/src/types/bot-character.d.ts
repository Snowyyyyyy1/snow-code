// The character renderer slot. A checkout that holds `private/character/mobile.ts` bundles it;
// every other build gets the stub (see apps/mobile/metro.config.js).
declare module "@t3tools/bot-character" {
  import type {
    BotCharacterColor,
    BotCharacterFrame,
    BotCharacterOption,
  } from "@t3tools/client-runtime/bot-activity";

  export interface BotCharacterPlayer {
    update(frame: BotCharacterFrame): void;
    /** Advances `seconds`; returns the new frame as SVG markup, or null when nothing moved. */
    step(seconds: number): string | null;
    /** The current frame as SVG markup. */
    still(): string;
    /** False once the character rests; stop stepping until the next update or fidget. */
    readonly playing: boolean;
    /** Starts a blink or a glance while the character rests; true when it now needs stepping. */
    fidget(): boolean;
  }

  export interface BotCharacterRenderer {
    readonly shapes: ReadonlyArray<BotCharacterOption>;
    readonly colors: ReadonlyArray<BotCharacterColor>;
    createPlayer(frame: BotCharacterFrame): BotCharacterPlayer;
  }

  export const characterRenderer: BotCharacterRenderer | null;
}
