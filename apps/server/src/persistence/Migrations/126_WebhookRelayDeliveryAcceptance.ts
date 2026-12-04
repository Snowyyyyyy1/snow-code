import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Unaccepted claims are crash windows: a restart releases them so the relay can retry.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE scheduled_task_webhook_relay_deliveries
    ADD COLUMN accepted_at TEXT
  `;
});
