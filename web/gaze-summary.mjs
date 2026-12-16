import {summarize} from "./metrics.mjs";

// Use the selected gaze reference as the target. The classifier has already
// verified dwell in both directions. Only startObserved has a preceding
// confirmed away interval, unlike a clip opening or a resumption after NA.
export function gazeSummary({intervals, durationMs, observableMs: validMs}) {
  const {starts: returns, gazeMs: towardMs} = summarize(intervals, 0, durationMs);
  // Both rates use all valid toward and away time. The detector has already
  // excluded uncertain spans and inferred time inside away turns.
  return {
    returns, towardMs, validMs,
    returnsPerMinute: validMs > 0 ? returns * 60000 / validMs : null,
    towardSecondsPerMinute: validMs > 0 ? towardMs * 60 / validMs : null,
  };
}
