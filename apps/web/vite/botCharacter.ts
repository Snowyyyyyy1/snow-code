import type { Plugin } from "vite-plus";

const BOT_CHARACTER_MODULE = "@t3tools/bot-character";

/**
 * Resolves the bot character renderer slot to the repository's clean-room engine.
 * Tests use the same renderer as application builds.
 */
export function botCharacterPlugin(): Plugin {
  const entry = `${import.meta.dirname}/../../../packages/bot-character/src/web.ts`;
  return {
    name: "t3code:bot-character",
    enforce: "pre",
    async resolveId(source, importer) {
      if (source !== BOT_CHARACTER_MODULE) return null;
      return this.resolve(entry, importer, { skipSelf: true });
    },
  };
}
