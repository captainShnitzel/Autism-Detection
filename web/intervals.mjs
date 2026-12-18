import {defaultIntervalToleranceMs, exclusionMask, parseCameraIntervals} from "./validation.mjs";

// Reuse the time grammar only. Reference labels are never calibration data.
export function parseIntervals(text, durationMs) {
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) throw new Error("Use a positive duration in ms.");
  if (!text.trim()) throw new Error("Enter at least one reference interval as start-end.");
  try {
    return parseCameraIntervals(text, durationMs);
  } catch (error) {
    throw new Error(error.message.replace(/camera interval/gi, "reference interval"));
  }
}

// End is the end of the observed away span. It may precede a tracking gap
// and does not by itself establish that the subject looked back.
export function compareIntervals(events, pairs, toleranceMs = defaultIntervalToleranceMs, cameraIntervals = [], durationMs = Number.MAX_SAFE_INTEGER, observed = null) {
  if (!Number.isSafeInteger(toleranceMs) || toleranceMs < 0) throw new Error("Invalid tolerance in ms.");
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) throw new Error("Use a positive duration in ms.");
  const {overlap} = exclusionMask(cameraIntervals, durationMs, toleranceMs);
  function eligible(ranges) {
    return ranges.filter(([start, end]) => {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
          start < 0 || start >= end || end > durationMs) throw new Error("Check the interval bounds.");
      // Half-open intervals touching a mask at one endpoint share no time.
      return overlap(start, end) === 0;
    }).sort((a, b) => a[0] - b[0]);
  }
  function hasMeasurement(start,end) {
    if (!observed) return true;
    let lo=0,hi=observed.length;
    while(lo<hi) {
      const mid=(lo+hi)>>>1;
      if(observed[mid].endMs<=start) lo=mid+1;
      else hi=mid;
    }
    return lo<observed.length && observed[lo].startMs<end;
  }
  const actual = eligible(events.map(e => [e.startMs, e.endMs]));
  const expected = eligible(pairs);
  // The two timelines consist of disjoint spans. Overlapping matches must
  // preserve order. Maximize matches, then minimize summed boundary errors.
  const columns = actual.length + 1;
  const cells = columns * (expected.length + 1);
  if (cells > 10000000) throw new Error("Too many interval pairs to compare in the browser.");
  const path = new Uint8Array(cells);
  const scores = new Float64Array(columns);
  const reward = 1 + 2 * toleranceMs * Math.min(actual.length, expected.length);
  for (let i = 1; i <= expected.length; i++) {
    const [start, end] = expected[i - 1];
    let diagonal = 0;
    for (let j = 1; j <= actual.length; j++) {
      const [a, b] = actual[j - 1];
      const first = Math.abs(a - start), last = Math.abs(b - end);
      const valid = a < end && start < b && first <= toleranceMs && last <= toleranceMs &&
        hasMeasurement(Math.max(a,start),Math.min(b,end));
      const paired = valid ? diagonal + reward - first - last : -1;
      const above = scores[j], left = scores[j - 1];
      const best = Math.max(paired, above, left);
      scores[j] = best;
      path[i * columns + j] = best === paired ? 1 : best === above ? 2 : 3;
      diagonal = above;
    }
  }

  let i = expected.length, j = actual.length;
  const rows = [];
  while (i || j) {
    const step = path[i * columns + j];
    if (step === 1) {
      const [expectedMs, expectedEndMs] = expected[--i];
      const [detectedMs, detectedEndMs] = actual[--j];
      const intersection = Math.min(expectedEndMs, detectedEndMs) - Math.max(expectedMs, detectedMs);
      const union = Math.max(expectedEndMs, detectedEndMs) - Math.min(expectedMs, detectedMs);
      rows.push({status: "Matched", expectedMs, expectedEndMs, detectedMs, detectedEndMs,
        errorMs: detectedMs - expectedMs, endErrorMs: detectedEndMs - expectedEndMs, iou: intersection / union});
    } else if (step === 2 || j === 0) {
      const [expectedMs, expectedEndMs] = expected[--i];
      rows.push({status: "Missed", expectedMs, expectedEndMs});
    } else {
      const [detectedMs, detectedEndMs] = actual[--j];
      rows.push({status: "Extra", detectedMs, detectedEndMs});
    }
  }
  rows.sort((a, b) => (a.expectedMs ?? a.detectedMs) - (b.expectedMs ?? b.detectedMs));
  const matched = rows.filter(r => r.status === "Matched");
  const tp = matched.length, total = actual.length + expected.length;
  const mean = key => tp ? matched.reduce((sum, r) => sum + Math.abs(r[key]), 0) / tp : null;
  return {
    toleranceMs, rows, tp, fp: actual.length - tp, fn: expected.length - tp,
    excludedEvents: events.length - actual.length, excludedReferences: pairs.length - expected.length,
    precision: actual.length ? tp / actual.length : null,
    recall: expected.length ? tp / expected.length : null,
    f1: total ? 2 * tp / total : null,
    maeMs: mean("errorMs"), endMaeMs: mean("endErrorMs"), meanIou: mean("iou"),
  };
}
