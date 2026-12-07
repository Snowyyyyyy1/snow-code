import { todoMediaEmbedUrl, type TodoMediaEmbed } from "@t3tools/client-runtime/state/todoLinks";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon, ExternalLinkIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { useRenderedAppearance } from "~/hooks/useTheme";

const X_EMBED_ORIGIN = "https://platform.twitter.com";
const X_DEFAULT_HEIGHT = 240;
const X_MIN_HEIGHT = 140;
const X_MAX_HEIGHT = 900;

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

/** Compact YouTube / X preview card rendered under a Today outline row, collapsible and safe on load failure. */
export function TodoMediaEmbedCard(props: {
  readonly embed: TodoMediaEmbed;
  readonly onOpenExternal: (url: string) => void;
}) {
  const gt = useGT();
  const appearance = useRenderedAppearance();
  const [collapsed, setCollapsed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [xHeight, setXHeight] = useState<number>(X_DEFAULT_HEIGHT);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);

  const isX = props.embed.kind === "x";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- listens to Twitter's cross-origin resize postMessage so the X embed card matches the tweet's height.
  useEffect(() => {
    if (!isX || collapsed || failed) return;
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== X_EMBED_ORIGIN) return;
      if (iframeRef.current !== null && event.source !== iframeRef.current.contentWindow) return;
      const nextHeight = parseXResizeHeight(event.data);
      if (nextHeight !== null) setXHeight(nextHeight);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [collapsed, failed, isX]);

  const iframeSrc = todoMediaEmbedUrl(props.embed, appearance);
  const providerLabel = props.embed.kind === "youtube" ? "YouTube" : "X";

  return (
    <div
      data-todo-media-embed={props.embed.key}
      data-todo-media-kind={props.embed.kind}
      onMouseDown={(event) => event.stopPropagation()}
      className="mt-1.5 max-w-[480px] overflow-hidden rounded-lg border border-border/70 bg-muted/25"
    >
      <div className="flex items-center gap-1.5 px-2 py-1 text-2xs text-muted-foreground">
        <button
          type="button"
          aria-expanded={!collapsed}
          aria-label={collapsed ? gt`Show preview` : gt`Hide preview`}
          onClick={() => setCollapsed((current) => !current)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1 text-left outline-none hover:text-foreground"
        >
          {collapsed ? (
            <ChevronRightIcon className="size-3 shrink-0" aria-hidden />
          ) : (
            <ChevronDownIcon className="size-3 shrink-0" aria-hidden />
          )}
          <span className="shrink-0 font-medium text-foreground/85">{providerLabel}</span>
          <span className="min-w-0 flex-1 truncate opacity-75">{props.embed.url}</span>
        </button>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Open link`}
          title={gt`Open link`}
          onClick={() => props.onOpenExternal(props.embed.url)}
        >
          <ExternalLinkIcon />
        </Button>
      </div>
      {collapsed ? null : failed ? (
        <div className="flex items-center justify-between gap-2 border-t border-border/60 px-3 py-2 text-xs text-muted-foreground">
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
        <div className="aspect-video w-full border-t border-border/60 bg-black/5">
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
        </div>
      ) : (
        <div className="w-full border-t border-border/60" style={{ height: `${xHeight}px` }}>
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
        </div>
      )}
    </div>
  );
}
