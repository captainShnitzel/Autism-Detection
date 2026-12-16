// Research proxies. Never pass annotations into these functions.
// Distances use eye widths, times use presentation timestamps in milliseconds.
const sides = ["left", "right"];
export const expressionSettings = Object.freeze({
  mouthOn: .20, mouthOff: .10, cheekOn: .20, cheekOff: .10,
  liftOn: .025, liftOff: .015, maxBlink: .45, maxStepMs: 100,
  sustainMs: 150, maxPassDelta: .35, minBaseline: 30,
});

const mean = (a, b) => (a+b)/2;
function quantile(values, q) {
  const xs = values.slice().sort((a,b) => a-b);
  return xs[Math.floor(q*(xs.length-1))];
}

function pair(o, channel, settings) {
  const e = o?.expression;
  if (!e || !["Left","Right"].every(side => Number.isFinite(e[channel+side]))) return null;
  const passes = o.expression_passes;
  if (passes && ["Left","Right"].some(side =>
      Math.abs(passes.forward[channel+side]-passes.reverse[channel+side]) > settings.maxPassDelta)) return null;
  return mean(e[channel+"Left"], e[channel+"Right"]);
}

function frame(o, next, durationMs, settings) {
  const time = o.timestamp_ms;
  const end = Math.min(next?.timestamp_ms ?? durationMs, durationMs, time + settings.maxStepMs);
  const head = o.head;
  const usable = Boolean(head) && o.reason !== "subject_rejected" && o.passes !== "head_conflict" &&
    (head?.source === "face_mesh" || o.tracking?.paired_crop === true) && Math.abs(head.yaw_deg) <= 40 && Math.abs(head.pitch_deg) <= 35;
  const e = o.expression;
  const mouth = usable ? pair(o,"smile",settings) : null;
  const blink = e && Math.max(e.blinkLeft, e.blinkRight);
  const eyes = usable && Number.isFinite(blink) && blink < settings.maxBlink &&
    sides.every(s => {
      const eye = o[s];
      return eye?.status === "ok" && eye.width_px >= 10 && eye.opening >= .15 &&
        [eye.iris_y,eye.vertical,eye.opening].every(Number.isFinite);
    });
  // Invert measure_eye's vertical offset. Both fitted contours use seven
  // landmarks in the roll-corrected eye coordinate system at the iris x.
  const lower = eyes ? sides.map(s => o[s].iris_y-o[s].vertical+o[s].opening/2) : null;
  const opening = eyes ? mean(o.left.opening, o.right.opening) : null;
  return {time, end, mouth, cheek: eyes ? pair(o,"cheek",settings) : null,
    lower, opening, blink, lift: null, au12: false, au6: false};
}

// Hysteresis only within a continuous sequence of valid measurements.
// A gap closes the interval. Never count missing samples as observed smiling.
function episodes(frames, field, flag, on, off, settings) {
  const intervals = [];
  let first = null;
  function close(j) {
    if (first == null) return;
    const startMs=frames[first].time, endMs=frames[j-1].end;
    if (j-first>=3 && endMs-startMs >= settings.sustainMs) {
      intervals.push({startMs,endMs});
      for (let k=first;k<j;k++) frames[k][flag]=true;
    }
    first=null;
  }
  for (const [i,f] of frames.entries()) {
    if (first!=null && frames[i-1].end !== f.time) close(i);
    if (f.end<=f.time || !Number.isFinite(f[field]) || f[field]<off) close(i);
    else if (first==null && f[field]>=on) first=i;
  }
  close(frames.length);
  return intervals;
}

export function overlapActions(mouth, cheeks) {
  const events=[];
  let i=0, j=0;
  while (i<mouth.length && j<cheeks.length) {
    const a=mouth[i], b=cheeks[j];
    const startMs=Math.max(a.startMs,b.startMs), endMs=Math.min(a.endMs,b.endMs);
    if (startMs<endMs) events.push({startMs,endMs,lagMs:b.startMs-a.startMs,
      mouthStartMs:a.startMs, cheekStartMs:b.startMs});
    if (a.endMs<=b.endMs) i++;
    if (b.endMs<=a.endMs) j++;
  }
  return events;
}

export function estimateSmiles(observations, durationMs, settings=expressionSettings) {
  const frames=observations.map((o,i) => frame(o,observations[i+1],durationMs,settings));
  const eligible=frames.filter(f=>f.lower && f.end>f.time);
  // Some model bundles return effectively constant zero cheekSquint.
  // Report an alternative explicitly. Never derive AU6 from a mouth smile.
  const channels=eligible.map(f=>f.cheek).filter(Number.isFinite);
  const dynamic=channels.length>=settings.minBaseline &&
    quantile(channels,.95)-quantile(channels,.05)>.01;
  const ready=eligible.length>=settings.minBaseline && eligible.at(-1).time-eligible[0].time>=1000;
  const method=dynamic ? "cheekSquint" : ready ? "lower-lid proxy" : "unavailable";
  if (!dynamic && ready) {
    const lower=[0,1].map(i=>quantile(eligible.map(f=>f.lower[i]),.75));
    const open=quantile(eligible.map(f=>f.opening),.75);
    for (const f of eligible) {
      const lift=lower.map((base,i)=>base-f.lower[i]);
      // Reject unilateral motion, wide open eyes and near closure.
      if (f.opening>=open*.5) f.lift=f.opening<=open*.96 && Math.min(...lift)>0 ?
        mean(...lift) : 0;
    }
  }
  const au12=episodes(frames,"mouth","au12",settings.mouthOn,settings.mouthOff,settings);
  const cheekField=dynamic?"cheek":"lift";
  const au6=episodes(frames,cheekField,"au6",dynamic?settings.cheekOn:settings.liftOn,
    dynamic?settings.cheekOff:settings.liftOff,settings);
  const synchrony=overlapActions(au12,au6);
  const smile=synchrony.filter(s=>s.endMs-s.startMs>=settings.sustainMs);
  const coverage=key=>frames.reduce((n,f)=>n+(Number.isFinite(f[key]) ? Math.max(0,f.end-f.time) : 0),0);
  return {frames,method,au12,au6,synchrony,smile,mouthMs:coverage("mouth"),cheekMs:coverage(cheekField),
    jointMs:frames.reduce((n,f)=>n+(Number.isFinite(f.mouth) && Number.isFinite(f[cheekField]) ?
      Math.max(0,f.end-f.time):0),0)};
}
