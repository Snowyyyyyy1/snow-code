import { getI18nCache, getI18nConfig, type I18nCache, type I18nConfig } from "gt-i18n/internal";

const INSTALLED = Symbol.for("snow-code.product-name-substitution");

// Upstream copy names the CLI as `t3`, `t3 <command>`, and `npx t3@<tag>`; only code spans change.
// Bare uppercase `T3` refers to the app itself unless naming T3 Connect, T3 Chat, T3 Account, or the T3 home directory.
export const substituteProductCopy = (value: string) =>
  value
    .replace(/T3([ -])Code/g, "Snow$1Code")
    .replace(
      /(?<![A-Za-z0-9_])T3(?![A-Za-z0-9_]|[- ]?(?:Connect|Chat|Account|account|Konto|home|Home|主目录|账户|帐户|アカウント|계정|Cuenta|cuenta|Compte|compte|Conta|conta|Конто|аккаунт|учетн|учётн))/g,
      "Snow Code",
    )
    .replace(/npx t3@/g, "npx @snowyy/snw@")
    .replace(/`t3(?=[\s`])/g, "`snw");

// The same catalog entry must map to the same object: hooks read translations as store
// snapshots, and a fresh object on every read re-renders forever.
const substitutedObjects = new WeakMap<object, unknown>();

function substituteProductName(value: unknown): unknown {
  if (typeof value === "string") return substituteProductCopy(value);
  if (typeof value !== "object" || value === null) return value;
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return value;
  const cached = substitutedObjects.get(value);
  if (cached !== undefined) return cached;
  const substituted = Array.isArray(value)
    ? value.map(substituteProductName)
    : Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, substituteProductName(entry)]),
      );
  substitutedObjects.set(value, substituted);
  return substituted;
}

/**
 * GT formats only catalog/source literals through this method; runtime values stay in the
 * separate values map, so user content is never rewritten.
 */
export function installProductNameSubstitution(): void {
  const config = getI18nConfig() as I18nConfig & { [INSTALLED]?: true };
  if (config[INSTALLED]) return;
  const cache = getI18nCache() as I18nCache & { [INSTALLED]?: true };
  const lookupTranslation = cache.lookupTranslation.bind(cache);
  cache.lookupTranslation = ((locale: string, content: never, options: never) =>
    substituteProductName(
      lookupTranslation(locale, content, options),
    )) as I18nCache["lookupTranslation"];
  const formatMessageTree = config.formatMessageTree.bind(config);
  config.formatMessageTree = ((tree: unknown, options: unknown) =>
    formatMessageTree(
      substituteProductName(tree) as Parameters<I18nConfig["formatMessageTree"]>[0],
      options as Parameters<I18nConfig["formatMessageTree"]>[1],
    )) as I18nConfig["formatMessageTree"];
  config[INSTALLED] = true;
  cache[INSTALLED] = true;
}
