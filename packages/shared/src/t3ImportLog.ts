// The server logs these around a T3 Code import at startup; the desktop reads its output tail to
// keep waiting instead of reporting a slow start as a failure, as it does for database migrations.
export const T3_IMPORT_STARTED_MESSAGE = "Importing T3 Code data. This can take a few minutes.";
export const T3_IMPORT_FINISHED_MESSAGE = "Finished the T3 Code import";

export function isRunningT3Import(output: string): boolean {
  return (
    output.lastIndexOf(T3_IMPORT_STARTED_MESSAGE) > output.lastIndexOf(T3_IMPORT_FINISHED_MESSAGE)
  );
}
