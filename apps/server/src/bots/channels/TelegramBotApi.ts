import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { constTrue } from "effect/Function";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import type { ChannelFile } from "./BotChannelRelay.ts";

const TELEGRAM_API_ORIGIN = "https://api.telegram.org";
/** Telegram's limit, in UTF-16 code units, for a plain-text message. */
export const TELEGRAM_MESSAGE_LIMIT = 4096;
const LONG_POLL_SECONDS = 30;
// Telegram holds a long poll open for LONG_POLL_SECONDS; past this the connection is gone.
const LONG_POLL_TIMEOUT = Duration.seconds(45);
const CALL_TIMEOUT = Duration.seconds(20);
const FILE_TIMEOUT = Duration.minutes(2);
/** The largest file the Bot API lets a bot download. */
export const TELEGRAM_DOWNLOAD_LIMIT_BYTES = 20 * 1024 * 1024;
// sendPhoto's limit; a larger image goes as a document.
const TELEGRAM_PHOTO_LIMIT_BYTES = 10 * 1000 * 1000;

const TelegramFileRef = Schema.Struct({
  file_id: Schema.String,
  file_size: Schema.optional(Schema.Number),
});

const TelegramAudio = Schema.Struct({
  ...TelegramFileRef.fields,
  /** In seconds, as the sender's client reports it. */
  duration: Schema.Number,
  mime_type: Schema.optional(Schema.String),
});

const TelegramMessage = Schema.Struct({
  message_id: Schema.Number,
  chat: Schema.Struct({ id: Schema.Number, type: Schema.String }),
  from: Schema.optional(Schema.Struct({ id: Schema.Number })),
  text: Schema.optional(Schema.String),
  caption: Schema.optional(Schema.String),
  /** The same photo at increasing sizes. */
  photo: Schema.optional(Schema.Array(TelegramFileRef)),
  document: Schema.optional(
    Schema.Struct({
      ...TelegramFileRef.fields,
      file_name: Schema.optional(Schema.String),
      mime_type: Schema.optional(Schema.String),
    }),
  ),
  voice: Schema.optional(TelegramAudio),
  /** A sound file sent as music rather than recorded in the chat. */
  audio: Schema.optional(TelegramAudio),
});
export type TelegramMessage = typeof TelegramMessage.Type;

const TelegramCallbackQuery = Schema.Struct({
  id: Schema.String,
  from: Schema.Struct({ id: Schema.Number }),
  data: Schema.optional(Schema.String),
  message: Schema.optional(
    Schema.Struct({
      message_id: Schema.Number,
      chat: Schema.Struct({ id: Schema.Number }),
      text: Schema.optional(Schema.String),
    }),
  ),
});
export type TelegramCallbackQuery = typeof TelegramCallbackQuery.Type;

const TelegramUpdate = Schema.Struct({
  update_id: Schema.Number,
  message: Schema.optional(TelegramMessage),
  callback_query: Schema.optional(TelegramCallbackQuery),
});
export type TelegramUpdate = typeof TelegramUpdate.Type;

export interface TelegramButton {
  readonly text: string;
  /** At most 64 bytes. */
  readonly data: string;
}

const envelope = <S extends Schema.Top>(result: S) =>
  Schema.Struct({
    ok: Schema.Boolean,
    result: Schema.optional(result),
    description: Schema.optional(Schema.String),
    parameters: Schema.optional(Schema.Struct({ retry_after: Schema.optional(Schema.Number) })),
  });

const decodeUpdates = Schema.decodeUnknownEffect(envelope(Schema.Array(TelegramUpdate)));
const decodeAny = Schema.decodeUnknownEffect(envelope(Schema.Unknown));
const decodeFile = Schema.decodeUnknownEffect(
  envelope(
    Schema.Struct({
      file_path: Schema.optional(Schema.String),
      file_size: Schema.optional(Schema.Number),
    }),
  ),
);

/** Carries no request or cause: the token is part of every Bot API and file URL. */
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
  /** One button per row. */
  readonly sendButtons: (
    chatId: number,
    text: string,
    buttons: ReadonlyArray<TelegramButton>,
  ) => Effect.Effect<void, TelegramApiError>;
  readonly answerCallbackQuery: (id: string, text: string) => Effect.Effect<void, TelegramApiError>;
  /** Replaces the text and drops the buttons. */
  readonly editMessageText: (
    chatId: number,
    messageId: number,
    text: string,
  ) => Effect.Effect<void, TelegramApiError>;
  readonly sendTyping: (chatId: number) => Effect.Effect<void, TelegramApiError>;
  /** `null` when the file is larger than `maxBytes`. */
  readonly downloadFile: (
    fileId: string,
    maxBytes: number,
  ) => Effect.Effect<Uint8Array | null, TelegramApiError>;
  readonly sendFile: (chatId: number, file: ChannelFile) => Effect.Effect<void, TelegramApiError>;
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
    body: Record<string, unknown> | FormData,
    timeout: Duration.Input,
    decode: (json: unknown) => Effect.Effect<Envelope<A>, Schema.SchemaError>,
  ) =>
    client
      .execute(
        HttpClientRequest.post(`${TELEGRAM_API_ORIGIN}/bot${token}/${method}`).pipe(
          body instanceof FormData
            ? HttpClientRequest.bodyFormData(body)
            : HttpClientRequest.bodyJsonUnsafe(body),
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
          allowed_updates: ["message", "callback_query"],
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
    sendButtons: (chatId, text, buttons) =>
      call(
        "sendMessage",
        {
          chat_id: chatId,
          text,
          reply_markup: {
            inline_keyboard: buttons.map((button) => [
              { text: button.text, callback_data: button.data },
            ]),
          },
        },
        CALL_TIMEOUT,
        decodeAny,
      ).pipe(Effect.asVoid),
    answerCallbackQuery: (id, text) =>
      call("answerCallbackQuery", { callback_query_id: id, text }, CALL_TIMEOUT, decodeAny).pipe(
        Effect.asVoid,
      ),
    editMessageText: (chatId, messageId, text) =>
      call(
        "editMessageText",
        { chat_id: chatId, message_id: messageId, text },
        CALL_TIMEOUT,
        decodeAny,
      ).pipe(Effect.asVoid),
    sendTyping: (chatId) =>
      call("sendChatAction", { chat_id: chatId, action: "typing" }, CALL_TIMEOUT, decodeAny).pipe(
        Effect.asVoid,
      ),
    downloadFile: Effect.fn("TelegramBotApi.downloadFile")(function* (fileId, maxBytes) {
      const file = yield* call("getFile", { file_id: fileId }, CALL_TIMEOUT, decodeFile);
      if (file.file_size !== undefined && file.file_size > maxBytes) return null;
      if (file.file_path === undefined) {
        return yield* new TelegramApiError({ method: "getFile", detail: "no file path" });
      }
      const bytes = yield* client
        .execute(HttpClientRequest.get(`${TELEGRAM_API_ORIGIN}/file/bot${token}/${file.file_path}`))
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap((response) => response.arrayBuffer),
          Effect.timeout(FILE_TIMEOUT),
          Effect.provideService(HttpClient.TracerDisabledWhen, constTrue),
          Effect.mapError(
            (cause) =>
              new TelegramApiError({
                method: "downloadFile",
                detail: cause._tag === "HttpClientError" ? cause.reason._tag : cause._tag,
              }),
          ),
        );
      return bytes.byteLength > maxBytes ? null : new Uint8Array(bytes);
    }),
    sendFile: (chatId, file) => {
      const asPhoto = file.kind === "image" && file.bytes.byteLength <= TELEGRAM_PHOTO_LIMIT_BYTES;
      const form = new FormData();
      form.append("chat_id", String(chatId));
      form.append(
        asPhoto ? "photo" : "document",
        new Blob([file.bytes], { type: file.mimeType }),
        file.name,
      );
      return call(asPhoto ? "sendPhoto" : "sendDocument", form, FILE_TIMEOUT, decodeAny).pipe(
        Effect.asVoid,
      );
    },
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
