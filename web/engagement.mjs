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
    if (!ratios.every(Number.isFinite)) return null;
    // Allow the ellipse intersection to corroborate partial closure only
    // when both lids have also narrowed, and require reopening below.
    const ratio=Math.max(...ratios);
    if (o.fitActive && ratio<.5 && ["left","right"].every(s=>
        o.mesh.lids?.[s]?.visible<.20)) return Math.min(ratio,.35);
    return ratio;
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

// Count a short confirmed closure within one look once. Keep the original
// measured spans for time, coverage, frame labels and overlap scoring.
export function lookEvents(intervals, spans, frames) {
  const gaps=new Map(spans.filter(s=>s.kind==="uncertain").map(s=>[s.startMs,s]));
  const output=[];
  let i=0;
  for(const next of intervals) {
    const prev=output.at(-1), gap=gaps.get(prev?.endMs);
    if (gap && prev.episode!=null && prev.episode===next.episode &&
        gap.endMs===next.startMs && gap.endMs-gap.startMs<=100 &&
        gap.displayContext==="toward" && prev.endReason==="unobservable") {
      while(i<frames.length && frames[i].time<gap.startMs) i++;
      let at=gap.startMs;
      for(;i<frames.length && frames[i].time<gap.endMs;i++) {
        const f=frames[i];
        if (f.time!==at || f.reason!=="blink" || f.inferred ||
            f.obs?.head?.source!=="face_mesh" || f.obs.passes!=="both") break;
        at=f.end;
      }
      if (at===gap.endMs) {
        output[output.length-1]={...next,startMs:prev.startMs,startObserved:prev.startObserved,
          unobservedMs:(prev.unobservedMs??0)+gap.endMs-gap.startMs};
        continue;
      }
    }
    output.push({...next});
  }
  return output;
}

// Estimate only the end of an established camera look when the last eye
// reading and the independently recovered profile agree. Preserve the
// measured end, the unscored frames and any confirmed departure.
export function profileEndpoints(looks,frames,cone) {
  let i=0;
  return looks.map(e=>{
    if(e.endReason!=="unobservable" || e.endMs-e.startMs<300) return e;
    while(i<frames.length && frames[i].time<e.endMs) i++;
    const prev=frames[i-1], anchor=prev?.obs?.head;
    if(!anchor || i<3 || frames[i]?.time!==e.endMs || prev.end!==e.endMs ||
        !frames.slice(i-3,i).every((f,k)=>f.raw==="toward" && f.kind==="toward" &&
          f.support==="two_eyes" && !f.inferred && f.obs?.passes==="crop_pair" &&
          f.obs.head?.source==="profile_retry" && f.end===frames[i-2+k].time &&
          f.time>=e.startMs && f.end-f.time<=60 && Number.isFinite(f.filtered) && f.filtered<cone)) return e;
    let end=e.endMs;
    for(let j=i;j<frames.length;j++) {
      const f=frames[j], h=f.obs?.head;
      if(f.kind!=="uncertain" || f.raw!=="uncertain" || f.reason!=="profile_consensus" ||
          f.obs?.passes!=="missing" || h?.source!=="profile_retry" || f.inferred ||
          f.time!==end || f.end<=end || f.end-e.endMs>100 ||
          !(Math.hypot(h.yaw_deg,h.pitch_deg)<cone) ||
          !(Math.hypot(h.yaw_deg-anchor.yaw_deg,h.pitch_deg-anchor.pitch_deg)<6)) break;
      end=f.end;
    }
    if(end===e.endMs) return e;
    return {...e, observedEndMs:e.endMs,endMs:end,method:"profile end estimate",
      unobservedMs:(e.unobservedMs??0)+end-e.endMs};
  });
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

export function trackEngagement(spans, bySpan, shortGapMs, allowRecovery, supportedOnly=false) {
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
        const recover = allowRecovery && gap && !brief && (!supportedOnly || supported);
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


// Require corroboration before a new toward interval can arm another
// disengagement. Preserve every raw measurement for review.
export function confirmReturns(spans, bySpan, verifyOpening=false) {
  let needsReturn=false, afterDescent=false;
  const rejected=[], output=[], groups=new Map();
  for (const span of spans) {
    const frames=bySpan.get(span) ?? [];
    let kind=span.kind;
    if (kind==="away") {
      needsReturn=true;
      const downMs = frames.reduce((ms,f)=>ms+
        (["socket_down","partial_down"].includes(f.reason) ? Math.min(100, f.end-f.time) : 0),0);
      afterDescent = downMs >= (span.endMs-span.startMs)/2;
    }
    if (kind==="toward" && needsReturn) {
      let firmMs=0;
      const length=span.endMs-span.startMs;
      for (const f of frames) {
        if (f.raw!=="toward" || f.inferred || f.support!=="two_eyes") continue;
        if (f.obs?.fitActive && ["left","right"].some(s=>f.obs.mesh.lids?.[s]?.visible < .35)) continue;
        firmMs+=Math.max(0,Math.min(f.end-f.time,100,span.endMs-f.time));
      }
      // A stable binocular window is sufficient even for brief looks.
      // Longer looks can be confirmed despite some eye motion.
      // If the lids and sockets are measured, check that the apparent return
      // has a real reopening. Otherwise an eye held low can rearm many events.
      const measurable=frames.filter(f=>f.socket);
      const openMs=measurable.reduce((n,f)=>n+(f.raw==="toward" && f.socket.openPair
        ? Math.min(100,f.end-f.time) : 0),0);
      const open=!verifyOpening || !afterDescent || measurable.length<3 || openMs>=Math.max(100,length/2);
      const confirmed=open && (frames.some(f=>f.focused || f.steadyPair) || (length>=500 && firmMs>=length*.5));
      if (confirmed) needsReturn=false;
      else {
        kind="uncertain";
        rejected.push({startMs:span.startMs,endMs:span.endMs,firmMs});
        for (const f of frames) {
          f.kind=kind;
          f.decision="unconfirmed_return";
        }
      }
    }
    let target=output.at(-1);
    if (target?.kind===kind && target.endMs===span.startMs) target.endMs=span.endMs;
    else {
      target={...span,kind};
      output.push(target);
      groups.set(target,[]);
    }
    for (const f of frames) groups.get(target).push(f);
  }
  return {spans:output,bySpan:groups,rejected};
}
