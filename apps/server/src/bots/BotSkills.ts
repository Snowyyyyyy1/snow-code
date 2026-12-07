import { BotError, type BotId, BotMemorySlug, TrimmedNonEmptyString } from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as BotStore from "./BotStore.ts";

// A memory slug's rules keep path separators and dots out of the skill's folder name too.
const BotSkillSlug = BotMemorySlug;
const BotSkillDescription = TrimmedNonEmptyString.check(
  Schema.isMaxLength(280),
  Schema.isPattern(/^[^\r\n]*$/),
);
export const BOT_SKILL_BODY_MAX_LENGTH = 20_000;
const BotSkillBody = TrimmedNonEmptyString.check(Schema.isMaxLength(BOT_SKILL_BODY_MAX_LENGTH));

export const BotSkillInput = Schema.Struct({
  slug: BotSkillSlug,
  description: BotSkillDescription,
  body: BotSkillBody,
});
export type BotSkillInput = typeof BotSkillInput.Type;

const decodeBotSkillInput = Schema.decodeUnknownEffect(BotSkillInput);

// A JSON string is a valid YAML double-quoted scalar, so any description stays one value.
const skillFile = (skill: BotSkillInput) =>
  [
    "---",
    `name: ${skill.slug}`,
    `description: ${JSON.stringify(skill.description)}`,
    "---",
    "",
    skill.body,
    "",
  ].join("\n");

/** `skills/<slug>/SKILL.md`, the layout both a Claude plugin and the skill scanners read. */
const writeBotSkill = Effect.fn("BotSkills.save")(function* (botId: BotId, input: unknown) {
  const { botsDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const refused = (message: string) => (cause: unknown) => new BotError({ message, botId, cause });
  const skill = yield* decodeBotSkillInput(input).pipe(
    Effect.mapError(
      refused(
        `A skill needs a lowercase slug without dots or slashes, a one-line description of at most 280 characters, and a body of at most ${BOT_SKILL_BODY_MAX_LENGTH} characters.`,
      ),
    ),
  );
  const directory = path.join(botsDir, botId, "skills", skill.slug);
  const filePath = path.join(directory, "SKILL.md");
  const io = refused("The skill could not be saved.");
  yield* fs.makeDirectory(directory, { recursive: true }).pipe(Effect.mapError(io));
  // The agent can write inside its bot's folder; a link there must not redirect this write.
  const expected = path.join(yield* fs.realPath(botsDir).pipe(Effect.mapError(io)), botId);
  const real = yield* fs.realPath(directory).pipe(Effect.mapError(io));
  const linked = yield* fs.readLink(filePath).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (linked || real !== path.join(expected, "skills", skill.slug)) {
    return yield* new BotError({
      message: "The skill's folder is a link, so the skill was not saved.",
      botId,
    });
  }
  const created = !(yield* fs.exists(filePath).pipe(Effect.mapError(io)));
  yield* writeFileStringAtomically({ filePath, contents: skillFile(skill) }).pipe(
    Effect.mapError(io),
  );
  return { slug: skill.slug, created };
});

/** Refused once the bot runs on another environment. */
export const saveBotSkill = Effect.fn("BotSkills.saveWhileHome")(function* (
  botId: BotId,
  input: unknown,
) {
  const bots = yield* BotStore.BotStore;
  return yield* bots.whileHome(botId, writeBotSkill(botId, input));
});
