import {
  makeThreadMessageOutboxStore,
  ThreadMessageOutboxStorageError,
} from "@t3tools/client-runtime/platform";
import * as Effect from "effect/Effect";

const KEY = "t3code:thread-message-outbox";

/** In localStorage, so tabs share it and a reload or an app restart keeps unsent messages. */
export const browserThreadMessageOutboxStore = makeThreadMessageOutboxStore((next) =>
  Effect.try({
    try: () => {
      const value = next(window.localStorage.getItem(KEY));
      if (value !== null) window.localStorage.setItem(KEY, value);
    },
    catch: (cause) => new ThreadMessageOutboxStorageError({ cause }),
  }),
);
