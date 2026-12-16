// Test actual pass measurements, independently of any fitted or averaged yaw.
export function pairedAway(obs, side, minimumYaw) {
  return obs?.passes === "both" && [obs.forward_direction, obs.backward_direction].every(v =>
    v?.length === 2 && v.every(Number.isFinite) && side*v[0] >= minimumYaw);
}

// A rapid side turn can hide an iris before the normal dwell test finishes.
// Only connect missing eye samples bracketed by measured same-side directions.
// Never supply a gaze vector or use the inferred time as observed evidence.
export function bridgeTurns(frames, samples, settings) {
  const {away, meshProfile, profileGapMs, transitionMs} = settings;
  const minYaw = meshProfile - 5;
  const reliable = f => f?.obs?.fitActive && !f.restrictedStart && f.obs.head?.source === "face_mesh" &&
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

  // A single crop cannot establish a head angle. It can corroborate a
  // one-frame interruption *inside* a run of measured same-side poses.
  // Never read the interpolated pose or promote this crop to a measurement.
  function isolatedCrop(i, side) {
    const f = frames[i], o = f.obs, crop = o?.tracking?.crop;
    const a = frames[i-1], b = frames[i+1];
    if (f.raw !== "uncertain" || f.offset !== null || f.reason !== "no_profile_consensus" ||
        o?.reason !== "no_profile_consensus" || o.head || o.passes !== "missing" ||
        f.restrictedStart || (o.reverse_yaw != null && !(side*o.reverse_yaw > 0)) ||
        o.tracking?.full_frame !== "no_face" || !(o.body?.min_visibility >= .8) ||
        crop?.reason !== "single_view" || crop.status !== "rejected" || crop.usable !== 1 ||
        crop.off_center !== 0 || crop.invalid_transform !== 0 ||
        crop.yaws?.length !== 1 || crop.pitches?.length !== 1 ||
        !missing(a,side) || !missing(b,side) || a.end !== f.time || f.end !== b.time ||
        !(a.time < f.time && f.time < b.time && b.time - a.time <= profileGapMs)) return false;

    const yaws = [a.obs.head.yaw_deg, crop.yaws[0], b.obs.head.yaw_deg];
    const pitches = [a.obs.head.pitch_deg, crop.pitches[0], b.obs.head.pitch_deg];
    return yaws.every(y => Number.isFinite(y) && side*y >= minYaw) &&
      pitches.every(Number.isFinite) && Math.max(...yaws)-Math.min(...yaws) <= 15 &&
      Math.max(...pitches)-Math.min(...pitches) <= 20;
  }

  // If a face fit drops, require direct agreement of both gaze passes at
  // entry and a sustained binocular measurement after gaze returns.
  const paired = (i, side) => measured(i,side) && pairedAway(frames[i].obs, side, away);
  function corroborated(i, j, side) {
    if (!paired(i-1,side) || frames[i-1].end !== frames[i].time) return false;
    // The first reading after an occlusion can still be monocular.
    const k = frames[j].support === "two_eyes" && paired(j,side) ? j : j+1;
    return paired(k,side) && paired(k+1,side) && frames[k].support === "two_eyes" &&
      frames[k+1].support === "two_eyes" && frames[k].end === frames[k+1].time &&
      (k === j || frames[j].end === frames[k].time);
  }

  const candidates = new Map();
  for (let i = 1; i < frames.length - 1; i++) {
    const side = Math.sign(frames[i].obs?.head?.yaw_deg);
    if (!side || !missing(frames[i], side) || !measured(i - 1, side) ||
        side * frames[i - 1].obs.head.yaw_deg < minYaw) continue;
    let j = i, peak = side * frames[i - 1].obs.head.yaw_deg, reverseSupport = false;
    let cropIndex = -1;
    while (j < frames.length && frames[j - 1].end === frames[j].time) {
      if (!missing(frames[j], side)) {
        if (cropIndex !== -1 || !isolatedCrop(j,side)) break;
        cropIndex = j++;
        continue;
      }
      const obs = frames[j++].obs;
      peak = Math.max(peak, side * obs.head.yaw_deg);
      if (Number.isFinite(obs.reverse_yaw) && side * obs.reverse_yaw >= minYaw) reverseSupport = true;
    }
    if (j === i || j === frames.length || frames[j - 1].end !== frames[j].time ||
        !measured(j, side) || side * frames[j].obs.head.yaw_deg < minYaw ||
        Math.max(peak, side * frames[j].obs.head.yaw_deg) < meshProfile) continue;

    const gapMs = frames[j].time - frames[i].time;
    if (gapMs > transitionMs) continue;
    if (cropIndex !== -1) {
      if (!corroborated(i,j,side)) continue;
    } else if (gapMs > profileGapMs &&
        (!reverseSupport || !measured(j + 1, side) || frames[j].end !== frames[j + 1].time)) continue;

    // A monocular estimate may bound the gap, but cannot anchor a turn alone.
    // Check the recent continuous history, including any earlier verified gap.
    let binocularMs = 0, binocularCount = 0;
    for (let k = i - 1; k >= 0 && frames[j].time - frames[k].time <= 2 * transitionMs; k--) {
      const f = frames[k];
      if (f.end !== frames[k + 1].time) break;
      if (candidates.get(k)?.side === side) continue;
      if (!measured(k, side)) break;
      if (f.support === "two_eyes" && f.obs.passes === "both") {
        binocularMs += f.end - f.time;
        binocularCount++;
      }
    }
    if (binocularCount < 2 || binocularMs < transitionMs / 2) continue;
    const gap = {side, cropIndex};
    for (let k = i; k < j; k++) candidates.set(k, gap);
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
      else if (candidates.get(end)?.side !== side) break;
      end++;
    }
    if (measuredMs >= transitionMs) {
      for (let k = first; k < end; k++) {
        const gap = candidates.get(k);
        if (!gap) continue;
        const f = frames[k];
        f.turnLink = gap.cropIndex < 0 ? "fitted" : gap.cropIndex === k ? "single_view" : "bracketed";
        Object.assign(f, {raw:"away", support:"inferred", reason:"turn_bridge", inferred:true});
        count++;
        ms += f.end - f.time;
      }
    }
    first = end;
  }
  return {count, ms};
}
