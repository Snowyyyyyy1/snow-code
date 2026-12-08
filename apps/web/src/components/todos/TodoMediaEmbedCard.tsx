import { todoMediaEmbedUrl, type TodoMediaEmbed } from "@t3tools/client-runtime/state/todoLinks";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, ExternalLinkIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { useRenderedAppearance } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";

const X_EMBED_ORIGIN = "https://platform.twitter.com";
const X_DEFAULT_HEIGHT = 240;
const X_MIN_HEIGHT = 140;
const X_MAX_HEIGHT = 900;
const MEDIA_LAZY_ROOT_MARGIN = "200px 0px";

function parseXResizeHeight(data: unknown): number | null {
  let payload: unknown = data;
  if (typeof payload === "string") {
    try {
      payload = JSON.parse(payload);
    } catch {
      return null;
    }
  }
  if (typeof payload !== "object" || payload === null) return null;
  const embed = (payload as Record<string, unknown>)["twttr.embed"];
  if (typeof embed !== "object" || embed === null) return null;
  const record = embed as Record<string, unknown>;
  if (record.method !== "twttr.private.resize" || !Array.isArray(record.params)) return null;
  const first = record.params[0];
  if (typeof first !== "object" || first === null) return null;
  const height = (first as Record<string, unknown>).height;
  if (typeof height !== "number" || !Number.isFinite(height)) return null;
  if (height < X_MIN_HEIGHT || height > X_MAX_HEIGHT) return null;
  return Math.round(height);
}

/** Compact YouTube / X preview card rendered under a Today outline row. */
export function TodoMediaEmbedCard(props: {
  readonly embed: TodoMediaEmbed;
  readonly onOpenExternal: (url: string) => void;
}) {
  const gt = useGT();
  const appearance = useRenderedAppearance();
  const [collapsed, setCollapsed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [xHeight, setXHeight] = useState<number>(X_DEFAULT_HEIGHT);
  const [nearViewport, setNearViewport] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

  const isX = props.embed.kind === "x";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to Twitter's cross-origin resize postMessage so the X embed card matches the tweet's height.
  useEffect(() => {
    if (!isX || collapsed || failed || !nearViewport) return;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== X_EMBED_ORIGIN) return;
      if (iframeRef.current !== null && event.source !== iframeRef.current.contentWindow) return;
      const nextHeight = parseXResizeHeight(event.data);
      if (nextHeight !== null) setXHeight(nextHeight);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [collapsed, failed, isX, nearViewport]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- mounts expensive embed iframes only once the card approaches the viewport.
  useEffect(() => {
    const card = cardRef.current;
    if (card === null || nearViewport) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setNearViewport(true);
          observer.disconnect();
        }
      },
      { rootMargin: MEDIA_LAZY_ROOT_MARGIN },
    );
    observer.observe(card);
    return () => observer.disconnect();
  }, [nearViewport]);

  const iframeSrc = todoMediaEmbedUrl(props.embed, appearance);
  const providerLabel = props.embed.kind === "youtube" ? "YouTube" : "X";
  const mountFrame = nearViewport && !collapsed && !failed;

  return (
    <div
      ref={cardRef}
      data-todo-media-embed={props.embed.key}
      data-todo-media-kind={props.embed.kind}
      onMouseDown={(event) => event.stopPropagation()}
      className={cn(
        "group/media relative mt-1.5 max-w-[480px] overflow-hidden rounded-lg border border-border/60 bg-background",
        collapsed && "w-fit border-transparent bg-transparent",
      )}
    >
      <div className="absolute right-1.5 top-1.5 z-10 flex items-center gap-0.5 rounded-md bg-background/85 p-0.5 opacity-0 shadow-sm ring-1 ring-border/60 backdrop-blur transition-opacity group-hover/media:opacity-100 group-focus-within/media:opacity-100">
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-expanded={!collapsed}
          aria-label={collapsed ? gt`Show preview` : gt`Hide preview`}
          title={collapsed ? gt`Show preview` : gt`Hide preview`}
          onClick={() => setCollapsed((current) => !current)}
        >
          {collapsed ? <ChevronRightIcon /> : <ChevronDownIcon />}
        </Button>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Open link`}
          title={gt`Open link`}
          onClick={() => props.onOpenExternal(props.embed.url)}
        >
          <ExternalLinkIcon />
        </Button>
      </div>
      {collapsed ? (
        <button
          type="button"
          aria-expanded="false"
          aria-label={gt`Show preview`}
          onClick={() => setCollapsed(false)}
          className="flex h-7 cursor-pointer items-center gap-1.5 rounded-full border border-border/60 bg-muted/40 px-2.5 text-2xs text-muted-foreground outline-none hover:bg-muted/70 hover:text-foreground"
        >
          <ChevronRightIcon className="size-3" aria-hidden />
          <span className="font-medium">{providerLabel}</span>
        </button>
      ) : failed ? (
        <div className="flex h-24 w-full max-w-[480px] flex-col items-center justify-center gap-2 px-3 text-xs text-muted-foreground">
          <span>
            <T>Preview unavailable.</T>
          </span>
          <Button
            type="button"
            size="xs"
            variant="outline"
            onClick={() => props.onOpenExternal(props.embed.url)}
          >
            <T>Open link</T>
          </Button>
        </div>
      ) : props.embed.kind === "youtube" ? (
        <div className="aspect-video w-full bg-black/5">
          {mountFrame ? (
            <iframe
              ref={iframeRef}
              src={iframeSrc}
              title={gt`YouTube video preview`}
              loading="lazy"
              referrerPolicy="strict-origin-when-cross-origin"
              // oxlint-disable-next-line react/iframe-missing-sandbox -- cross-origin youtube-nocookie player requires its own origin alongside scripts.
              sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-presentation"
              allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
              allowFullScreen
              onError={() => setFailed(true)}
              className="size-full border-0"
            />
          ) : null}
        </div>
      ) : (
        <div className="w-full" style={{ height: `${xHeight}px` }}>
          {mountFrame ? (
            <iframe
              ref={iframeRef}
              key={`${props.embed.key}:${appearance}`}
              src={iframeSrc}
              title={gt`X post preview`}
              loading="lazy"
              referrerPolicy="strict-origin-when-cross-origin"
              // oxlint-disable-next-line react/iframe-missing-sandbox -- cross-origin X embed player requires its own origin alongside scripts.
              sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
              onError={() => setFailed(true)}
              className="size-full border-0"
            />
          ) : null}
        </div>
      )}
    </div>
  );
}
