// This module receives the detector's final events. It has no path back into inference.
export const tolerances = [500, 1000, 2000];

export function parseTimes(text, durationMs) {
  const tokens = text.trim().split(/[,;\s]+/).filter(Boolean);
  if (!tokens.length) throw new Error("Enter at least one reference time.");
  const times = tokens.map(token => {
    const match = /^(?:(\d+):([0-5]\d)|([0-9]+))(?:\.(\d{1,3}))?$/.exec(token);
    if (!match) throw new Error(`Check “${token}”. Use minutes:seconds or seconds.`);
    const seconds = match[3] ? Number(match[3]) : Number(match[1]) * 60 + Number(match[2]);
    const ms = seconds * 1000 + Number((match[4] ?? "").padEnd(3, "0"));
    if (!Number.isSafeInteger(ms) || ms > durationMs) throw new Error(`${token} falls outside this clip.`);
    return ms;
  }).sort((a, b) => a - b);
  if (new Set(times).size !== times.length) throw new Error("Each reference time must be unique.");
  return times;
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
