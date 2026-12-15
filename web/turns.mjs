// A rapid side turn can hide an iris before the normal dwell test finishes.
// Only connect missing eye samples bracketed by measured same-side directions.
// Never supply a gaze vector or use the inferred time as observed evidence.
export function bridgeTurns(frames, samples, settings) {
  const {away, meshProfile, profileGapMs, transitionMs} = settings;
  const minYaw = meshProfile - 5;
  const reliable = f => f?.obs?.fitActive && f.obs.head?.source === "face_mesh" &&
    Number.isFinite(f.obs.head.yaw_deg) && f.end > f.time && f.end - f.time <= profileGapMs &&
    !["conflict", "head_conflict"].includes(f.obs.passes) &&
    !["subject_rejected", "head_conflict", "pass_conflict"].includes(f.obs.reason);
  const measured = (i, side) => {
    const f = frames[i], yaw = samples[i]?.[1];
    return reliable(f) && f.raw === "away" && f.reason === "eye_direction" &&
      ["one_eye", "two_eyes"].includes(f.support) && Number.isFinite(yaw) && side * yaw >= away;
  };
  const missing = (f, side) => reliable(f) && f.raw === "uncertain" && f.offset === null &&
    f.obs.reason === "eyes_unusable" && f.obs.passes === "missing" &&
    (f.obs.reverse_yaw == null || (Number.isFinite(f.obs.reverse_yaw) && side * f.obs.reverse_yaw > 0)) &&
    ["eyes_unusable", "profile_pending"].includes(f.reason) && side * f.obs.head.yaw_deg >= minYaw;

  const candidates = new Set();
  for (let i = 1; i < frames.length - 1; i++) {
    const side = Math.sign(frames[i].obs?.head?.yaw_deg);
    if (!side || !missing(frames[i], side) || !measured(i - 1, side) ||
        side * frames[i - 1].obs.head.yaw_deg < minYaw) continue;
    let j = i, peak = side * frames[i - 1].obs.head.yaw_deg, reverseSupport = false;
    while (j < frames.length && missing(frames[j], side) && frames[j - 1].end === frames[j].time) {
      const obs = frames[j++].obs;
      peak = Math.max(peak, side * obs.head.yaw_deg);
      if (Number.isFinite(obs.reverse_yaw) && side * obs.reverse_yaw >= minYaw) reverseSupport = true;
    }
    if (j === i || j === frames.length || frames[j - 1].end !== frames[j].time ||
        !measured(j, side) || side * frames[j].obs.head.yaw_deg < minYaw ||
        Math.max(peak, side * frames[j].obs.head.yaw_deg) < meshProfile) continue;

    // A longer interruption needs reverse tracking support through
    // the gap and a second measured direction on the far side.
    const gapMs = frames[j].time - frames[i].time;
    if (gapMs > transitionMs || (gapMs > profileGapMs &&
        (!reverseSupport || !measured(j + 1, side) || frames[j].end !== frames[j + 1].time))) continue;

    // A monocular estimate may bound the gap, but cannot anchor a turn alone.
    // Check the recent continuous history, including any earlier verified gap.
    let binocularMs = 0, binocularCount = 0;
    for (let k = i - 1; k >= 0 && frames[j].time - frames[k].time <= 2 * transitionMs; k--) {
      const f = frames[k];
      if (f.end !== frames[k + 1].time) break;
      if (candidates.has(k) && side * f.obs.head.yaw_deg > 0) continue;
      if (!measured(k, side)) break;
      if (f.support === "two_eyes" && f.obs.passes === "both") {
        binocularMs += f.end - f.time;
        binocularCount++;
      }
    }
    if (binocularCount < 2 || binocularMs < transitionMs / 2) continue;
    for (let k = i; k < j; k++) candidates.add(k);
    i = j - 1;
  }

  // A brief movement with a dropout must remain uncertain if there is too
  // little measured time to confirm the transition. Stage gaps until then.
  let count = 0, ms = 0;
  if (!candidates.size) return {count, ms};
  for (let first = 0; first < frames.length;) {
    const side = Math.sign(samples[first]?.[1]);
    if (!measured(first, side)) { first++; continue; }
    let end = first, measuredMs = 0;
    while (end < frames.length && (end === first || frames[end - 1].end === frames[end].time)) {
      const f = frames[end];
      if (measured(end, side)) measuredMs += f.end - f.time;
      else if (!candidates.has(end)) break;
      end++;
    }
    if (measuredMs >= transitionMs) {
      for (let k = first; k < end; k++) {
        if (!candidates.has(k)) continue;
        const f = frames[k];
        Object.assign(f, {raw:"away", support:"inferred", reason:"turn_bridge", inferred:true});
        count++;
        ms += f.end - f.time;
      }
    }
    first = end;
  }
  return {count, ms};
}
