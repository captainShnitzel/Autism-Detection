// Manual labels enter scoring only, after the detector has finished.
const references = ["down", "toward", "away", "closed", "uncertain"];

export function parseFrameLabels(text, durationMs, unified=false) {
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) throw new Error("Use a positive duration in ms.");
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  if (lines.shift() !== "time_ms,label" || !lines.length) {
    throw new Error("Use the header time_ms,label and at least one frame label.");
  }
  const seen = new Set();
  return lines.map((line, i) => {
    const [time, label, extra] = line.split(",");
    const timeMs = Number(time);
    if (!/^\d+$/.test(time) || !Number.isSafeInteger(timeMs) || timeMs >= durationMs ||
        !references.includes(label) || extra !== undefined) {
      throw new Error(`Invalid frame label on line ${i+2}. Use an in-clip integer ms and ${(unified ? references.slice(1) : references).join("/")}.`);
    }
    if (seen.has(timeMs)) throw new Error(`Duplicate frame time on line ${i+2}.`);
    seen.add(timeMs);
    return {timeMs, label:unified && label==="down" ? "away" : label};
  }).sort((a, b) => a.timeMs - b.timeMs);
}

// Score the displayed state at this exact time. Never extend a frame across
// a gap or count a head-turn interpolation as an observed direction.
export function prediction(frames, timeMs) {
  let low = 0, high = frames.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (frames[mid].time <= timeMs) low = mid + 1;
    else high = mid;
  }
  const f = frames[low-1];
  if (!f || f.end <= timeMs || f.inferred) return "uncertain";
  if (f.kind === "away" && f.motion?.simulatedVector) return "down";
  return f.kind;
}

export function scoreFrames(result, labels, keep = () => true) {
  const confusion = Object.fromEntries(references.map(label =>
    [label, {down: 0, toward: 0, away: 0, uncertain: 0}]));
  const binary = {correct: 0, wrong: 0, unscored: 0};
  let excluded = 0;
  for (const {timeMs, label:input} of labels) {
    const label = result.reviewVersion && input==="down" ? "away" : input;
    if (!keep(timeMs)) {
      excluded++;
      continue;
    }
    const actual = prediction(result.frames, timeMs);
    confusion[label][actual]++;
    if (label === "closed" || label === "uncertain") continue;
    if (actual === "uncertain") binary.unscored++;
    else if ((label === "toward") === (actual === "toward")) binary.correct++;
    else binary.wrong++;
  }
  if (result.reviewVersion) {
    delete confusion.down;
    for (const row of Object.values(confusion)) delete row.down;
  }
  return {total: labels.length, excluded, confusion, binary};
}
