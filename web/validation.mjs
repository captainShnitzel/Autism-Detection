// Manual calibration intervals are distinct from reference event timestamps.
// Only the latter are used in the one-to-one comparison after detection.
export const defaultIntervalToleranceMs = 500;
export const defaultPointToleranceMs = 1000;
export const tolerances = [defaultIntervalToleranceMs, defaultPointToleranceMs, 2000];
export const intervalTolerances = [100, 250, ...tolerances];

export function parseTimes(text, durationMs) {
  const tokens = text.trim().split(/[,;\s]+/).filter(Boolean);
  if (!tokens.length) throw new Error("Enter at least one reference time.");
  const times = tokens.map(token => {
    // Keep decimal seconds unambiguous. Only M.SS.fraction has two dots.
    const clock = token.replace(/^(\d+)\.([0-5]\d\.\d{1,3})$/, "$1:$2");
    const match = /^(?:(\d+):([0-5]\d)|([0-9]+))(?:\.(\d{1,3}))?$/.exec(clock);
    if (!match) throw new Error(`Check “${token}”. Use minutes:seconds or seconds.`);
    const seconds = match[3] ? Number(match[3]) : Number(match[1]) * 60 + Number(match[2]);
    const ms = seconds * 1000 + Number((match[4] ?? "").padEnd(3, "0"));
    if (!Number.isSafeInteger(ms) || ms > durationMs) throw new Error(`${token} falls outside this clip.`);
    return ms;
  }).sort((a, b) => a - b);
  if (new Set(times).size !== times.length) throw new Error("Each reference time must be unique.");
  return times;
}

// Accept the same time formats as the comparison panel, paired as start-end.
export function parseCameraIntervals(text, durationMs) {
  if (!text.trim()) return [];
  const ranges = text.trim().replace(/\s*[-–]\s*/g, "-").split(/[,;\s]+/).filter(Boolean);
  if (!ranges.length) throw new Error("Enter a camera interval or clear the field.");
  const intervals = ranges.map(range => {
    const pair = range.split("-");
    if (pair.length !== 2 || !pair.every(Boolean)) throw new Error("Enter camera intervals as start-end.");
    const [start, end] = pair.map(token => parseTimes(token, durationMs)[0]);
    if (start >= end) throw new Error("Each camera interval must end after it starts.");
    return [start, end];
  }).sort((a, b) => a[0] - b[0]);
  if (intervals.some(([start], i) => i && start < intervals[i-1][1])) {
    throw new Error("Camera intervals must not overlap.");
  }
  return intervals;
}

// Merge padded ranges so overlapping margins are deducted only once.
export function exclusionMask(intervals, durationMs, toleranceMs) {
  const ranges = [];
  for (const [start, end] of [...intervals].sort((a, b) => a[0] - b[0])) {
    const a = Math.max(0, start - toleranceMs), b = Math.min(durationMs, end + toleranceMs);
    const last = ranges.at(-1);
    if (last && last[1] >= a) last[1] = Math.max(last[1], b);
    else ranges.push([a, b]);
  }
  const keep = ms => !ranges.some(([a, b]) => ms >= a && ms <= b);
  const overlap = (start, end) => ranges.reduce((sum, [a, b]) =>
    sum + Math.max(0, Math.min(end, b) - Math.max(start, a)), 0);
  const scoredMs = durationMs - overlap(0, durationMs);
  return {keep, overlap, scoredMs};
}

// Sensitivity analysis only. Preserve the reported event times and counts.
export function lastTowardBoundaries(events) {
  return events.map(e=>({startMs:e.startMs-(e.gapMs ?? 0)}));
}

// Ordered one-to-one assignment. Maximize matches, then minimize total absolute error.
// Nearest-neighbor matching can consume the only valid match for a later event.
export function compareEvents(events, referenceTimes, toleranceMs) {
  const actual = events.map(event => event.startMs).sort((a, b) => a - b);
  const expected = [...referenceTimes].sort((a, b) => a - b);
  const columns = actual.length + 1;
  const cells = columns * (expected.length + 1);
  if (cells > 10000000) throw new Error("Too many event pairs to compare in the browser.");
  const path = new Uint8Array(cells);
  const scores = new Float64Array(columns);
  const reward = 1 + toleranceMs * Math.min(actual.length, expected.length);
  for (let i = 1; i <= expected.length; i++) {
    let diagonal = 0;
    for (let j = 1; j <= actual.length; j++) {
      const above = scores[j];
      const left = scores[j - 1];
      const error = Math.abs(expected[i - 1] - actual[j - 1]);
      const paired = error <= toleranceMs ? diagonal + reward - error : -1;
      const best = Math.max(paired, above, left);
      scores[j] = best;
      path[i * columns + j] = best === paired ? 1 : best === above ? 2 : 3;
      diagonal = above;
    }
  }

  let i = expected.length;
  let j = actual.length;
  const rows = [];
  while (i || j) {
    const step = path[i * columns + j];
    if (step === 1) {
      const expectedMs = expected[--i];
      const detectedMs = actual[--j];
      rows.push({expectedMs, detectedMs, errorMs: detectedMs - expectedMs, status: "Matched"});
    } else if (step === 2 || j === 0) {
      rows.push({expectedMs: expected[--i], status: "Missed"});
    } else {
      rows.push({detectedMs: actual[--j], status: "Extra"});
    }
  }
  rows.sort((a, b) => (a.expectedMs ?? a.detectedMs) - (b.expectedMs ?? b.detectedMs));
  const matched = rows.filter(row => row.status === "Matched");
  const tp = matched.length;
  const total = actual.length + expected.length;
  return {
    toleranceMs, rows, tp, fp: actual.length - tp, fn: expected.length - tp,
    precision: actual.length ? tp / actual.length : null,
    recall: expected.length ? tp / expected.length : null,
    f1: total ? 2 * tp / total : null,
    maeMs: tp ? matched.reduce((sum, row) => sum + Math.abs(row.errorMs), 0) / tp : null,
  };
}
