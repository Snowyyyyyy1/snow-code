import type { Plugin } from "vite-plus";

const BOT_CHARACTER_MODULE = "@t3tools/bot-character";

/**
 * Resolves the bot character renderer slot. The renderer is kept out of this repository, so a
 * checkout that holds `private/character/web.ts` builds with it and every other build gets the stub.
 * Tests always get the stub, so they pass the same way in every checkout.
 */
export function botCharacterPlugin({ usePrivate }: { readonly usePrivate: boolean }): Plugin {
  const privateEntry = `${import.meta.dirname}/../../../private/character/web.ts`;
  const stubEntry = `${import.meta.dirname}/../src/components/bots/characterStub.ts`;
  return {
    name: "t3code:bot-character",
    enforce: "pre",
    async resolveId(source, importer) {
      if (source !== BOT_CHARACTER_MODULE) return null;
      const options = { skipSelf: true };
      return (
        (usePrivate ? await this.resolve(privateEntry, importer, options) : null) ??
        this.resolve(stubEntry, importer, options)
      );
    },
  };
}
