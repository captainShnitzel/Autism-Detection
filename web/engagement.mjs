// Operate on time-stamped evidence. Missing time never contributes to gaze duration.
const closureMs = 400;
const memoryMs = 2500;
const maxBlindMs = 200;

export function markBlinks(frames, baseline) {
  const aperture = f => {
    const o = f?.obs;
    if (!o?.left || !o.right || Math.abs(o.head?.yaw_deg) > 35) return null;
    const ratios = ["left", "right"].map(side => {
      const v = o[side].opening;
      return Number.isFinite(v) ? v / (baseline?.[side]?.opening ?? 0.35) : NaN;
    });
    return ratios.every(Number.isFinite) ? Math.max(...ratios) : null;
  };
  for (let i = 1; i < frames.length; i++) {
    const opening = aperture(frames[i]);
    if (opening == null || opening > 0.35) continue;
    let j = i + 1;
    while (j < frames.length && (aperture(frames[j]) ?? 1) <= 0.35) j++;
    if (j < frames.length && frames[j].time - frames[i].time <= closureMs
        && aperture(frames[i - 1]) > 0.45 && aperture(frames[j]) > 0.45) {
      for (let k = i; k < j; k++) {
        Object.assign(frames[k], {raw: "uncertain", support: "none", reason: "blink"});
      }
    }
    i = j - 1;
  }
}

function continuation(gapFrames, gap) {
  if (gap.endMs - gap.startMs > memoryMs || !gapFrames.length) return false;
  let last = gap.startMs;
  let tracked = 0;
  for (const f of gapFrames) {
    if (f.obs?.reason === "subject_rejected" || f.obs?.passes === "head_conflict") return false;
    if (!f.obs?.head || f.inferred) continue;
    if (f.time - last > maxBlindMs) return false;
    last = Math.min(f.end, f.time + 100);
    tracked += last - f.time;
  }
  return gap.endMs - last <= maxBlindMs && tracked >= 0.8 * (gap.endMs - gap.startMs);
}

function supportedDeparture(prior, gap, away, bySpan) {
  if (prior.endMs - prior.startMs < 300 || away.endMs - away.startMs < 300) return false;
  const missing = bySpan.get(gap) ?? [];
  if (!continuation(missing, gap)) return false;
  // Require sustained agreement before the gap, and strong evidence after it.
  const before = bySpan.get(prior) ?? [];
  const after = bySpan.get(away) ?? [];
  const strong = (list, kind) => list.reduce((ms, f) => ms +
    (f.raw === kind && !f.inferred && ["two_eyes", "head"].includes(f.support)
      && f.obs?.passes === "both" ? Math.min(100, f.end - f.time) : 0), 0);
  if (strong(before.filter(f => f.time >= prior.endMs - 500), "toward") < 150) return false;
  const onset = after.filter(f => f.time < away.startMs + 500);
  const turn = onset.filter(f => f.support === "head" && Math.abs(f.obs?.head?.yaw_deg) >= 55);
  const downwardMs = onset.reduce((ms, f) => ms + (f.reason === "downward_proxy"
    && f.obs?.passes === "both" ? Math.min(100, f.end - f.time) : 0), 0);
  if (strong(onset, "away") < 200 && turn.length < 4 && downwardMs < 300) return false;
  if (gap.endMs - gap.startMs <= 400) return true;
  // Longer gaps also require actual directional evidence inside the gap.
  const evidence = missing.filter(f => f.obs?.passes === "both" && f.offset >= 24 &&
    !["blink", "narrow_eyes"].includes(f.reason));
  const trendMs = evidence.reduce((sum, f) => sum + Math.min(100, f.end - f.time), 0);
  return trendMs >= 100 && evidence.length >= 3 &&
    !missing.some(f => f.raw === "toward" && f.support === "two_eyes");
}

export function trackEngagement(spans, bySpan, shortGapMs, allowRecovery) {
  const intervals = [];
  const events = [];
  const candidates = [];
  const recovered = [];
  let state = "unknown";
  let gap = null;
  let prior = null;
  let episode = 0;
  for (const span of spans) {
    if (span.kind === "uncertain") {
      gap = span;
      state = state === "engaged" ? "tracking_lost" : "unknown";
      continue;
    }
    const brief = gap && gap.endMs - gap.startMs <= shortGapMs;
    if (span.kind === "toward") {
      const resumed = state === "tracking_lost" && (brief || (gap.endMs - gap.startMs <= 500
        && continuation(bySpan.get(gap) ?? [], gap)));
      if (!resumed) episode++;
      intervals.push({startMs: span.startMs, endMs: span.endMs, episode,
        startObserved: prior?.kind === "away" && (!gap || Boolean(brief)),
        endReason: "unobservable"});
      state = "engaged";
    } else {
      if (state === "engaged" || state === "tracking_lost") {
        const interval = intervals.at(-1);
        const supported = gap && !brief && supportedDeparture(prior, gap, span, bySpan);
        if (supported) recovered.push({startMs: gap.startMs, endMs: gap.endMs});
        const recover = allowRecovery && gap && !brief;
        if (gap && !brief && !supported) candidates.push({startMs: gap.startMs, endMs: gap.endMs});
        if (!gap || brief || recover) {
          const event = {startMs: span.startMs, endMs: span.endMs};
          const inferred = (bySpan.get(span) ?? []).reduce((sum, f) =>
            sum + (f.inferred ? Math.max(0, f.end - f.time) : 0), 0);
          if (inferred) event.inferredMs = inferred;
          interval.endReason = gap ? "look-away-gap" : "look-away";
          if (gap) {
            event.gapMs = gap.endMs - gap.startMs;
            interval.departureMs = span.startMs;
            if (recover) {
              event.recovered = interval.recovered = true;
              event.gapEvidence = supported ? "supported" : "endpoints_only";
            }
          }
          events.push(event);
        }
      }
      state = "disengaged";
    }
    prior = span;
    gap = null;
  }
  if (spans.at(-1)?.kind === "toward") intervals.at(-1).endReason = "cutoff";
  return {intervals, events, candidates, recovered, episodes: episode};
}
