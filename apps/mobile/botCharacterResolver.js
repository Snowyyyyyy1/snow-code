const fs = require("node:fs");
const path = require("node:path");

const BOT_CHARACTER_MODULE = "@t3tools/bot-character";

/**
 * Resolves the bot character renderer slot. The renderer is kept out of this repository, so a
 * checkout that holds `private/character/mobile.ts` bundles it and every other build gets the stub.
 */
function withBotCharacterRenderer(config, workspaceRoot) {
  const privateEntry = path.join(workspaceRoot, "private", "character", "mobile.ts");
  const stubEntry = path.join(__dirname, "src", "features", "bots", "characterStub.ts");
  const resolveNext = config.resolver?.resolveRequest;
  return {
    ...config,
    resolver: {
      ...config.resolver,
      resolveRequest(context, moduleName, platform) {
        if (moduleName === BOT_CHARACTER_MODULE) {
          return {
            type: "sourceFile",
            filePath: fs.existsSync(privateEntry) ? privateEntry : stubEntry,
          };
        }
        return (resolveNext ?? context.resolveRequest)(context, moduleName, platform);
      },
    },
  };
}

module.exports = { withBotCharacterRenderer };
