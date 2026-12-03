import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { constTrue } from "effect/Function";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

const TELEGRAM_API_ORIGIN = "https://api.telegram.org";
/** Telegram's limit, in UTF-16 code units, for a plain-text message. */
export const TELEGRAM_MESSAGE_LIMIT = 4096;
const LONG_POLL_SECONDS = 30;
// Telegram holds a long poll open for LONG_POLL_SECONDS; past this the connection is gone.
const LONG_POLL_TIMEOUT = Duration.seconds(45);
const CALL_TIMEOUT = Duration.seconds(20);

const TelegramMessage = Schema.Struct({
  message_id: Schema.Number,
  chat: Schema.Struct({ id: Schema.Number, type: Schema.String }),
  from: Schema.optional(Schema.Struct({ id: Schema.Number })),
  text: Schema.optional(Schema.String),
});
export type TelegramMessage = typeof TelegramMessage.Type;

const TelegramUpdate = Schema.Struct({
  update_id: Schema.Number,
  message: Schema.optional(TelegramMessage),
});
export type TelegramUpdate = typeof TelegramUpdate.Type;

const envelope = <S extends Schema.Top>(result: S) =>
  Schema.Struct({
    ok: Schema.Boolean,
    result: Schema.optional(result),
    description: Schema.optional(Schema.String),
    parameters: Schema.optional(Schema.Struct({ retry_after: Schema.optional(Schema.Number) })),
  });

const decodeUpdates = Schema.decodeUnknownEffect(envelope(Schema.Array(TelegramUpdate)));
const decodeAny = Schema.decodeUnknownEffect(envelope(Schema.Unknown));

/** Carries no request or cause: the token is part of every Bot API URL. */
export class TelegramApiError extends Schema.TaggedError<TelegramApiError>()("TelegramApiError", {
  method: Schema.String,
  detail: Schema.String,
  retryAfterSeconds: Schema.optional(Schema.Number),
}) {
  override get message(): string {
    return `Telegram ${this.method} failed: ${this.detail}`;
  }
}

export interface TelegramBotApi {
  readonly getUpdates: (
    offset: number | undefined,
  ) => Effect.Effect<ReadonlyArray<TelegramUpdate>, TelegramApiError>;
  readonly sendMessage: (chatId: number, text: string) => Effect.Effect<void, TelegramApiError>;
  readonly sendTyping: (chatId: number) => Effect.Effect<void, TelegramApiError>;
}

interface Envelope<A> {
  readonly ok: boolean;
  readonly result?: A | undefined;
  readonly description?: string | undefined;
  readonly parameters?: { readonly retry_after?: number | undefined } | undefined;
}

export const make = (client: HttpClient.HttpClient, token: string): TelegramBotApi => {
  const call = <A>(
    method: string,
    body: Record<string, unknown>,
    timeout: Duration.Input,
    decode: (json: unknown) => Effect.Effect<Envelope<A>, Schema.SchemaError>,
  ) =>
    client
      .execute(
        HttpClientRequest.post(`${TELEGRAM_API_ORIGIN}/bot${token}/${method}`).pipe(
          HttpClientRequest.bodyJsonUnsafe(body),
        ),
      )
      .pipe(
        Effect.flatMap((response) => response.json),
        Effect.timeout(timeout),
        // Spans record the URL, which holds the token.
        Effect.provideService(HttpClient.TracerDisabledWhen, constTrue),
        Effect.flatMap(decode),
        Effect.mapError(
          (cause) =>
            new TelegramApiError({
              method,
              detail: cause._tag === "HttpClientError" ? cause.reason._tag : cause._tag,
            }),
        ),
        Effect.flatMap((response) =>
          response.ok && response.result !== undefined
            ? Effect.succeed(response.result)
            : Effect.fail(
                new TelegramApiError({
                  method,
                  detail: response.description ?? "not ok",
                  ...(response.parameters?.retry_after === undefined
                    ? {}
                    : { retryAfterSeconds: response.parameters.retry_after }),
                }),
              ),
        ),
      );

  return {
    getUpdates: (offset) =>
      call(
        "getUpdates",
        {
          timeout: LONG_POLL_SECONDS,
          allowed_updates: ["message"],
          ...(offset === undefined ? {} : { offset }),
        },
        LONG_POLL_TIMEOUT,
        decodeUpdates,
      ),
    sendMessage: (chatId, text) =>
      Effect.forEach(
        splitTelegramText(text),
        (chunk) => call("sendMessage", { chat_id: chatId, text: chunk }, CALL_TIMEOUT, decodeAny),
        { discard: true },
      ),
    sendTyping: (chatId) =>
      call("sendChatAction", { chat_id: chatId, action: "typing" }, CALL_TIMEOUT, decodeAny).pipe(
        Effect.asVoid,
      ),
  };
};

/** Splits at the last line break, else the last space, before the limit; never inside a surrogate pair. */
export function splitTelegramText(
  text: string,
  limit: number = TELEGRAM_MESSAGE_LIMIT,
): ReadonlyArray<string> {
  const chunks: Array<string> = [];
  let rest = text;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    const lineBreak = window.lastIndexOf("\n");
    const space = window.lastIndexOf(" ");
    let cut = lineBreak > 0 ? lineBreak : space > 0 ? space : limit;
    const code = rest.charCodeAt(cut - 1);
    if (cut === limit && code >= 0xd800 && code <= 0xdbff) cut -= 1;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^[\n ]/, "");
  }
  if (rest.length > 0) chunks.push(rest);
  return chunks;
}
