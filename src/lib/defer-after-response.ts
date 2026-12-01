import { after } from "next/server";

/**
 * Run `fn` after the response flushes via Next.js `after()` — required on
 * Workers/Edge runtimes that abort un-awaited background I/O once the
 * response returns. Outside a request scope (unit tests, scripts) `after()`
 * throws, so we fall back to running inline. The callback's promise is
 * always swallowed: deferred analytics/notifications must never break or
 * reject into the request path.
 */
export function deferAfterResponse(fn: () => Promise<unknown> | void): void {
  const run = () => {
    try {
      Promise.resolve(fn()).catch(() => {});
    } catch {
      // sync throw — nothing to do
    }
  };
  try {
    after(run);
  } catch {
    run();
  }
}
