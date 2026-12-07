/**
 * Inline URL recognition and YouTube / X media embed parsing for Today outline lines.
 * Pure, so web, desktop, and mobile share identical link safety and embed rules.
 */

export interface TodoTextLink {
  readonly start: number;
  readonly end: number;
  readonly href: string;
  readonly display: string;
}

export type TodoMediaEmbed =
  | {
      readonly kind: "youtube";
      readonly key: string;
      readonly videoId: string;
      readonly startSeconds?: number;
      readonly url: string;
    }
  | {
      readonly kind: "x";
      readonly key: string;
      readonly postId: string;
      readonly url: string;
    };

const URL_CANDIDATE_PATTERN =
  /(?:https?:\/\/|www\.)[^\s<>"'\u2063，。、；：！？（）【】《》「」『』]+/gi;
const SIMPLE_TRAILING_PUNCTUATION = /[.,;:!?'"，。、；：！？）】》」』]+$/;
const YOUTUBE_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com"]);
const X_HOSTS = new Set([
  "x.com",
  "www.x.com",
  "mobile.x.com",
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
]);
const YOUTUBE_ID_PATTERN = /^[\w-]{11}$/;
const X_POST_ID_PATTERN = /^\d{1,25}$/;

function trimTrailingPunctuation(raw: string): string {
  let value = raw;
  for (;;) {
    const trimmed = value.replace(SIMPLE_TRAILING_PUNCTUATION, "");
    if (trimmed !== value) {
      value = trimmed;
      continue;
    }
    const last = value.at(-1);
    if (last === ")" || last === "]" || last === "}") {
      const open = last === ")" ? "(" : last === "]" ? "[" : "{";
      let opens = 0;
      let closes = 0;
      for (const ch of value) {
        if (ch === open) opens++;
        else if (ch === last) closes++;
      }
      if (closes > opens) {
        value = value.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return value;
}

/** Validates an external web link: only `http:` and `https:` without embedded credentials. */
export function normalizeTodoLinkHref(raw: string): string | null {
  const candidate = /^www\./i.test(raw) ? `https://${raw}` : raw;
  if (/^https?:\/\/$/i.test(candidate)) return null;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.hostname === "" || parsed.username !== "" || parsed.password !== "") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function findTodoLinks(text: string): ReadonlyArray<TodoTextLink> {
  if (!/https?:\/\/|www\./i.test(text)) return [];
  const links: TodoTextLink[] = [];
  for (const match of text.matchAll(URL_CANDIDATE_PATTERN)) {
    const start = match.index;
    if (start > 0 && /[\w@]/.test(text[start - 1]!)) continue;
    const display = trimTrailingPunctuation(match[0]);
    if (display === "") continue;
    const href = normalizeTodoLinkHref(display);
    if (href === null) continue;
    links.push({ start, end: start + display.length, href, display });
  }
  return links;
}

function parseYoutubeStartSeconds(raw: string | null): number | undefined {
  if (raw === null || raw === "") return undefined;
  if (/^\d+s?$/.test(raw)) {
    const seconds = Number.parseInt(raw, 10);
    return seconds > 0 ? seconds : undefined;
  }
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(raw);
  if (match === null) return undefined;
  const total = Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
  return total > 0 ? total : undefined;
}

function parseYoutubeVideoId(url: URL): string | null {
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split("/").filter(Boolean);
  let videoId: string | null = null;
  if (host === "youtu.be") {
    videoId = segments[0] ?? null;
  } else if (YOUTUBE_HOSTS.has(host)) {
    if (segments[0] === "watch" && segments.length === 1) {
      videoId = url.searchParams.get("v");
    } else if (
      (segments[0] === "shorts" || segments[0] === "live" || segments[0] === "embed") &&
      segments.length >= 2
    ) {
      videoId = segments[1] ?? null;
    }
  }
  return videoId !== null && YOUTUBE_ID_PATTERN.test(videoId) ? videoId : null;
}

function parseXPostId(url: URL): string | null {
  if (!X_HOSTS.has(url.hostname.toLowerCase())) return null;
  const segments = url.pathname.split("/").filter(Boolean);
  let statusIndex = -1;
  if (segments[1] === "status") {
    statusIndex = 2;
  } else if (segments[0] === "i" && segments[1] === "web" && segments[2] === "status") {
    statusIndex = 3;
  }
  const postId = statusIndex > 0 ? segments[statusIndex] : undefined;
  return postId !== undefined && X_POST_ID_PATTERN.test(postId) ? postId : null;
}

export function parseTodoMediaEmbedFromUrl(href: string): TodoMediaEmbed | null {
  const normalized = normalizeTodoLinkHref(href);
  if (normalized === null) return null;
  const url = new URL(normalized);
  const videoId = parseYoutubeVideoId(url);
  if (videoId !== null) {
    const startSeconds = parseYoutubeStartSeconds(
      url.searchParams.get("t") ?? url.searchParams.get("start"),
    );
    return {
      kind: "youtube",
      key: `youtube:${videoId}`,
      videoId,
      ...(startSeconds === undefined ? {} : { startSeconds }),
      url: normalized,
    };
  }
  const postId = parseXPostId(url);
  if (postId !== null) {
    return {
      kind: "x",
      key: `x:${postId}`,
      postId,
      url: normalized,
    };
  }
  return null;
}

/** Extracts deduplicated YouTube / X embeds from all valid links in a line. */
export function parseTodoMediaEmbeds(text: string): ReadonlyArray<TodoMediaEmbed> {
  const embeds: TodoMediaEmbed[] = [];
  const seen = new Set<string>();
  for (const link of findTodoLinks(text)) {
    const embed = parseTodoMediaEmbedFromUrl(link.href);
    if (embed !== null && !seen.has(embed.key)) {
      seen.add(embed.key);
      embeds.push(embed);
    }
  }
  return embeds;
}

export function todoMediaEmbedUrl(embed: TodoMediaEmbed, theme: "light" | "dark"): string {
  if (embed.kind === "youtube") {
    const url = new URL(`/embed/${embed.videoId}`, "https://www.youtube-nocookie.com");
    url.searchParams.set("rel", "0");
    if (embed.startSeconds !== undefined) {
      url.searchParams.set("start", String(embed.startSeconds));
    }
    return url.toString();
  }
  const url = new URL("/embed/Tweet.html", "https://platform.twitter.com");
  url.searchParams.set("id", embed.postId);
  url.searchParams.set("theme", theme);
  url.searchParams.set("dnt", "true");
  return url.toString();
}
