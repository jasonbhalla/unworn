/**
 * The browser's own timers, taken when this file loads.
 *
 * While a session runs with the page's time simulated, `setTimeout` in the
 * page waits for simulated time (see `page-timers.ts`). Unworn's own waiting
 * is for real things (a video encoder, the display's next frame, a hint that
 * fades), so it uses these.
 */

type Start = (handler: () => void, ms?: number) => ReturnType<typeof setTimeout>;
type Stop = (id: ReturnType<typeof setTimeout> | undefined) => void;

const start = globalThis.setTimeout as Start;
const stop = globalThis.clearTimeout as Stop;

export const realSetTimeout: Start = (handler, ms) => start.call(globalThis, handler, ms);
export const realClearTimeout: Stop = (id) => stop.call(globalThis, id);
