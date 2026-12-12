/**
 * [POS]: the only place upstream "T3 Code" copy becomes "Snow Code" in translated UI; every client installs it at i18n start.
 * Catalog text and interpolated values equal to "T3 Code" are renamed; otherAppName exempts a value.
 * [PROTOCOL]: Update this header on change, then check CLAUDE.md
 */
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

const UPSTREAM_PRODUCT_NAME = "T3 Code";

/**
 * Names another app that is called "T3 Code" (the T3 Code import). A boxed string is never
 * `===` the upstream product name, so the value substitution leaves it, and GT formats it as text.
 */
export const otherAppName = (name: string): string => new String(name) as unknown as string;

// A value is rewritten only when it is exactly the upstream product name; other names and user
// content pass through.
function substituteProductValues<T extends { readonly values?: unknown } | undefined>(
  options: T,
): T {
  const values = options?.values;
  if (typeof values !== "object" || values === null) return options;
  const entries = Object.entries(values);
  if (!entries.some(([, value]) => value === UPSTREAM_PRODUCT_NAME)) return options;
  return {
    ...options,
    values: Object.fromEntries(
      entries.map(([key, value]) => [key, value === UPSTREAM_PRODUCT_NAME ? "Snow Code" : value]),
    ),
  };
}

/**
 * GT formats catalog/source literals through this method. Runtime values stay in the separate
 * values map; only a value that is exactly "T3 Code" is renamed, so user content is not rewritten.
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
  type FormatOptions = Parameters<I18nConfig["formatMessageTree"]>[1];
  config.formatMessageTree = ((tree: unknown, options: FormatOptions) =>
    formatMessageTree(
      substituteProductName(tree) as Parameters<I18nConfig["formatMessageTree"]>[0],
      substituteProductValues(options),
    )) as I18nConfig["formatMessageTree"];
  config[INSTALLED] = true;
  cache[INSTALLED] = true;
}
