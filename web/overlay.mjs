import {gazeAt} from "./gaze.mjs";
import {gazeSummary} from "./gaze-summary.mjs";
import {totalMs} from "./clinical.mjs";
import {timecode} from "./metrics.mjs";

// Whole-clip values are independent of the current playhead. A missing
// observation window must stay distinguishable from zero detections.
export function clipSummary(result) {
  const {towardMs, returns, validMs} = gazeSummary(result);
  const {smile, jointMs} = result.expressions;
  const seconds = ms => ms > 0 && ms < 100 ? "<0.1 s" : (ms / 1000).toFixed(1) + " s";
  return [
    ["clip", "Full clip", timecode(result.durationMs)],
    ["toward", "Toward target", validMs ? seconds(towardMs) : "—"],
    ["returns", "Gaze returns", validMs ? String(returns) : "—"],
    ["disengagement", "Disengagements", validMs ? String(result.events.length) : "—"],
    ["smiling", "Possible smiles", jointMs ? smile.length + " · " + seconds(totalMs(smile)) : "—"],
  ];
}

// Half-open intervals shared by the player, both timeline lanes and MP4.
// Never carry a previous expression into an unmeasured timestamp.
export function frameAt(frames, ms) {
  let low = 0, high = frames?.length ?? 0;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (frames[mid].time <= ms) low = mid + 1;
    else high = mid;
  }
  const frame = frames?.[low - 1];
  return frame && ms < frame.end ? frame : null;
}

const gazeLabels = {
  toward: "Gaze toward target", away: "Gaze away", uncertain: "Gaze uncertain",
};
const smileLabels = {
  smiling: "Possible smile", absent: "No smile detected", uncertain: "Smile uncertain",
};

export function reviewLabels(result, ms) {
  const span = gazeAt(result.spans, ms);
  const gazeFrame = frameAt(result.frames, ms);
  const gaze = span && span.startMs <= ms && ms < span.endMs && !gazeFrame?.inferred
    ? span.kind : "uncertain";
  const value = frameAt(result.expressions?.frames, ms)?.smile;
  const smile = value === true ? "smiling" : value === false ? "absent" : "uncertain";
  return [{kind:gaze, text:gazeLabels[gaze]}, {kind:smile, text:smileLabels[smile]}];
}
