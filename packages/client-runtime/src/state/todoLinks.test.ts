import { describe, expect, it } from "vite-plus/test";

import {
  findTodoLinks,
  normalizeTodoLinkHref,
  parseTodoMediaEmbedFromUrl,
  parseTodoMediaEmbeds,
  todoMediaEmbedUrl,
} from "./todoLinks.ts";

describe("todoLinks", () => {
  it("detects http/https/www URLs, strips trailing punctuation, and preserves balanced parens", () => {
    const links = findTodoLinks(
      "看 https://en.wikipedia.org/wiki/Foo_(bar)，还有 (www.example.com/docs?q=1)! 和 http://localhost:3000/test.",
    );
    expect(links).toEqual([
      {
        start: 2,
        end: 41,
        href: "https://en.wikipedia.org/wiki/Foo_(bar)",
        display: "https://en.wikipedia.org/wiki/Foo_(bar)",
      },
      {
        start: 46,
        end: 70,
        href: "https://www.example.com/docs?q=1",
        display: "www.example.com/docs?q=1",
      },
      {
        start: 75,
        end: 101,
        href: "http://localhost:3000/test",
        display: "http://localhost:3000/test",
      },
    ]);
  });

  it("rejects unsafe protocols, embedded credentials, and bare schemes", () => {
    expect(normalizeTodoLinkHref("javascript:alert(1)")).toBeNull();
    expect(normalizeTodoLinkHref("data:text/html,<h1>hi</h1>")).toBeNull();
    expect(normalizeTodoLinkHref("file:///etc/passwd")).toBeNull();
    expect(normalizeTodoLinkHref("https://user:pass@example.com")).toBeNull();
    expect(normalizeTodoLinkHref("https://")).toBeNull();
    expect(findTodoLinks("javascript:alert(1) data:text/plain,hi mailto:a@b.com")).toEqual([]);
  });

  it("recognizes YouTube watch, short, shorts, and timestamp URLs", () => {
    expect(
      parseTodoMediaEmbedFromUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s"),
    ).toEqual({
      kind: "youtube",
      key: "youtube:dQw4w9WgXcQ",
      videoId: "dQw4w9WgXcQ",
      startSeconds: 90,
      url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s",
    });
    expect(parseTodoMediaEmbedFromUrl("https://youtu.be/dQw4w9WgXcQ?t=45")).toEqual({
      kind: "youtube",
      key: "youtube:dQw4w9WgXcQ",
      videoId: "dQw4w9WgXcQ",
      startSeconds: 45,
      url: "https://youtu.be/dQw4w9WgXcQ?t=45",
    });
    expect(parseTodoMediaEmbedFromUrl("https://youtube.com/shorts/abcdefghijk")).toEqual({
      kind: "youtube",
      key: "youtube:abcdefghijk",
      videoId: "abcdefghijk",
      url: "https://youtube.com/shorts/abcdefghijk",
    });

    const embed = parseTodoMediaEmbedFromUrl("https://youtu.be/dQw4w9WgXcQ?t=90")!;
    expect(todoMediaEmbedUrl(embed, "dark")).toBe(
      "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?rel=0&start=90",
    );
  });

  it("recognizes X and Twitter status URLs and deduplicates embeds within a line", () => {
    const embeds = parseTodoMediaEmbeds(
      "参考 https://x.com/t3dotgg/status/1899999999999999999 和 https://twitter.com/t3dotgg/status/1899999999999999999 还有 https://x.com/i/web/status/1234567890",
    );
    expect(embeds).toEqual([
      {
        kind: "x",
        key: "x:1899999999999999999",
        postId: "1899999999999999999",
        url: "https://x.com/t3dotgg/status/1899999999999999999",
      },
      {
        kind: "x",
        key: "x:1234567890",
        postId: "1234567890",
        url: "https://x.com/i/web/status/1234567890",
      },
    ]);
    expect(todoMediaEmbedUrl(embeds[0]!, "dark")).toBe(
      "https://platform.twitter.com/embed/Tweet.html?id=1899999999999999999&theme=dark&dnt=true",
    );
  });
});
