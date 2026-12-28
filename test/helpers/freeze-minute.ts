import { setSystemTime } from "bun:test";

// Pin the clock to the start of the current minute so a test that fills a
// per-minute rate-limit window can't straddle a window boundary.
export function freezeAtMinuteStart(): void {
  setSystemTime(new Date(Math.floor(Date.now() / 60000) * 60000));
}

export function restoreClock(): void {
  setSystemTime();
}
