import { getI18nCache, getI18nConfig, type I18nCache, type I18nConfig } from "gt-i18n/internal";

const PRODUCT_NAME_PATTERN = /T3 Code/g;
const INSTALLED = Symbol.for("snow-code.product-name-substitution");

function substituteProductName(value: unknown): unknown {
  if (typeof value === "string") return value.replace(PRODUCT_NAME_PATTERN, "Snow Code");
  if (Array.isArray(value)) return value.map(substituteProductName);
  if (typeof value !== "object" || value === null) return value;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, substituteProductName(entry)]),
  );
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
