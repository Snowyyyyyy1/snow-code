const path = require("node:path");

const BOT_CHARACTER_MODULE = "@t3tools/bot-character";

/**
 * Resolves the bot character renderer slot to the repository's clean-room mobile engine.
 */
function withBotCharacterRenderer(config, workspaceRoot) {
  const entry = path.join(workspaceRoot, "packages", "bot-character", "src", "mobile.ts");
  const resolveNext = config.resolver?.resolveRequest;
  return {
    ...config,
    resolver: {
      ...config.resolver,
      resolveRequest(context, moduleName, platform) {
        if (moduleName === BOT_CHARACTER_MODULE) {
          return {
            type: "sourceFile",
            filePath: entry,
          };
        }
        return (resolveNext ?? context.resolveRequest)(context, moduleName, platform);
      },
    },
  };
}

module.exports = { withBotCharacterRenderer };
