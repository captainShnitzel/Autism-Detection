// Independent research estimates. No reference labels or gaze states enter
// either detector. Distances are in eye widths and times are in milliseconds.
export const expressionSettings = Object.freeze({
  mouthOn: .50, mouthOff: .10, mouthQuality: .65, mouthMs: 150,
  cheekOn: .20, cheekOff: .10, cheekQuality: .60, cheekMs: 200,
  liftOn: .045, liftOff: .015, maxBlink: .45, maxStepMs: 100,
  maxPassDelta: .35, minBaseline: 30, maxRiseMs: 600,
});

// Frame display is separate from the two action detectors. A null overlap
// means one region was unscorable, even if the other action was confirmed.
export function expressionState(frame) {
  if (frame?.smile) return "smiling";
  if (frame?.profileCandidate || frame?.reviewSmile) return "candidate";
  if (frame?.au12) return "mouth";
  return frame?.smile == null ? "uncertain" : "absent";
}

export const expressionLabels = Object.freeze({
  mouth: "Lip-corner smile", smiling: "Combined smile", candidate:"Partial smile",
  absent: "No smile detected", uncertain: "Smile uncertain",
});

// The worker's smile flag remains the original AU12/AU6 intersection.
// Count overlapping evidence once. Touching endpoints and separate movements
// stay distinct. Only an already supported AU12 group may span a lost fit.
function smileWindows(mouth, expressions) {
  const inputs=[];
  const add=(events,source)=>{
    for(const {startMs,endMs} of events??[]) {
      if(endMs>startMs) inputs.push({startMs,endMs,source});
    }
  };
  add(mouth,"AU12");
  add(expressions.synchrony??expressions.smile,"AU12 + AU6");
  add(expressions.smileReview,expressions.reviewMs ? "Profile" : "Joint rise");
  inputs.sort((a,b)=>a.startMs-b.startMs || b.endMs-a.endMs);
  const events=[];
  for(const {startMs,endMs,source} of inputs) {
    const last=events.at(-1);
    if(!last || startMs>=last.endMs) {
      events.push({startMs,endMs,evidence:[source]});
    } else {
      last.endMs=Math.max(last.endMs,endMs);
      if(!last.evidence.includes(source)) last.evidence.push(source);
    }
  }
  return events;
}

export function overallSmiles(expressions) {
  const events=smileWindows(expressions.au12,expressions);
  const samples=expressions.mouthSamples ? smileWindows(expressions.mouthSamples,expressions) : events;
  let i=0, durationMs=0;
  for(const event of events) {
    let measured=0;
    while(i<samples.length && samples[i].startMs<event.endMs) {
      measured+=samples[i].endMs-samples[i].startMs;
      i++;
    }
    const gap=event.endMs-event.startMs-measured;
    if(gap>0) event.unobservedMs=gap;
    durationMs+=measured;
  }
  // Profile analysis reports aggregate coverage, so do not add potentially
  // overlapping coverage times. Measured positives always supply a lower bound.
  const validMs=Math.max(expressions.mouthMs??0,expressions.jointMs??0,
    expressions.reviewMs??0,durationMs);
  return {events,samples,validMs,durationMs};
}

// Count only the measured part of a mouth event outside AU6. Splitting
// one mouth event around an overlap must not inflate the event count.
export function mouthOnlyMs({frames, jointMs}) {
  if (!jointMs) return null;
  return frames.reduce((ms, f) => ms + (f.au12 && f.smile===false ? f.end - f.time : 0), 0);
}

const mean = (a, b) => (a+b)/2;
const score = n => Number.isFinite(n) && n>=0 && n<=1;
function quantile(values, q) {
  const xs = values.slice().sort((a,b) => a-b);
  return xs[Math.floor(q*(xs.length-1))];
}

// These are quality weights, not calibrated probabilities. Screen each
// measurement separately so a weak mouth fit cannot veto cheek activity.
function pair(o, channel, settings) {
  const e=o.expression;
  const left=e?.[channel+"Left"], right=e?.[channel+"Right"];
  if (!score(left) || !score(right)) return null;
  const passes=o.expression_passes;
  let quality=.75; // A single fit has less support than two agreeing passes.
  // If only one pass supplied this pair, retain its single-fit quality.
  const supplied = view => ["Left","Right"].some(side => view?.[channel+side] != null);
  if (passes && supplied(passes.forward) && supplied(passes.reverse)) {
    const differences=["Left","Right"].map(side=>{
      const a=passes.forward?.[channel+side], b=passes.reverse?.[channel+side];
      return score(a) && score(b) ? Math.abs(a-b) : Infinity;
    });
    const delta=Math.max(...differences);
    if (delta>settings.maxPassDelta) return null;
    quality=1-delta;
  }
  return {average:mean(left,right), maximum:Math.max(left,right), quality};
}

function lid(o, side) {
  const eye=o[side];
  if (!eye || !Number.isFinite(eye.width_px) || eye.width_px<10) return null;
  // Prefer contours fitted at the eye midpoint, independent of iris position.
  // Crop-only observations instead carry the fitted edges at the iris x.
  const fit=o.fitted?.lids?.[side];
  let lower, opening;
  if (Number.isFinite(fit?.lower) && Number.isFinite(fit?.upper)) {
    lower=fit.lower;
    opening=lower-fit.upper;
  } else if (eye.status==="ok" && [eye.iris_y,eye.vertical,eye.opening].every(Number.isFinite)) {
    opening=eye.opening;
    lower=eye.iris_y-eye.vertical+opening/2;
  }
  if (!(opening>=.15 && opening<=.8)) return null;
  const quality=Math.min(1,eye.width_px/15,1-10*(eye.lid_error??0));
  return {lower,opening,quality};
}

function frame(o, next, durationMs, settings) {
  const time=o.timestamp_ms;
  const end=Math.min(next?.timestamp_ms ?? durationMs, durationMs, time + settings.maxStepMs);
  const head=o.head;
  const mouthOnly=head?.source==="profile_retry" && o.expression?.source==="crop_mouth";
  const usable=end>time && o.reason!=="subject_rejected" && o.passes!=="head_conflict" &&
    (head?.source==="face_mesh" || o.tracking?.paired_crop===true || mouthOnly) &&
    Number.isFinite(head?.yaw_deg) && Number.isFinite(head?.pitch_deg) &&
    Math.abs(head.yaw_deg)<=40 && Math.abs(head.pitch_deg)<=35;
  const f={time,end,mouth:null,mouthIntensity:null,mouthQuality:null,cheek:null,cheekQuality:null,
    lower:null,opening:null,blink:null,lift:null,lidQuality:null,au12:false,au6:false,smile:null};
  if (!usable) return f;

  const mouth=pair(o,"smile",settings);
  if (mouth) {
    f.mouthQuality=mouth.quality;
    if (mouth.quality>=settings.mouthQuality) {
      f.mouth=mouth.average;
      // Allow asymmetric corner pulls with either an open or a closed mouth.
      f.mouthIntensity=.6*mouth.average+.4*mouth.maximum;
    }
  }
  // A paired mouth-only crop establishes no eye-region evidence.
  if (mouthOnly) return f;
  const blink=pair(o,"blink",settings);
  if (!blink) return f;
  f.blink=blink.maximum;
  if (f.blink>=settings.maxBlink) return f;
  if ([o.left,o.right].some(eye=>["narrow","off_frame","small","missing"].includes(eye?.status))) return f;

  // Direct cheek scores do not need an iris position or a gaze vector.
  const cheeks=pair(o,"cheek",settings);
  if (cheeks) {
    f.cheekQuality=Math.min(cheeks.quality,blink.quality);
    if (f.cheekQuality>=settings.cheekQuality) f.cheek=cheeks.average;
  }
  const left=lid(o,"left"), right=lid(o,"right");
  if (left && right) {
    f.lidQuality=Math.min(left.quality,right.quality,blink.quality);
    if (f.lidQuality>=settings.cheekQuality) {
      f.lower=[left.lower,right.lower];
      f.opening=mean(left.opening,right.opening);
    }
  }
  return f;
}

// Suppress isolated excursions within a continuous run. No smoothing across
// blinks, gaps or unusable frames. Preserve the source measurements for CSV.
function filtered(frames,i,key) {
  const a=frames[i-1], b=frames[i], c=frames[i+1];
  if (a?.end!==b.time || b.end!==c?.time ||
      ![a[key],b[key],c[key]].every(Number.isFinite)) return b[key];
  return quantile([a[key],b[key],c[key]],.5);
}

// Require sustained intensity, then include the continuous rise above the
// midpoint leading into that event. Bound the lookback on long plateaus.
function episodes(frames, field, flag, on, off, minMs, maxRiseMs) {
  const intervals=[];
  let first=null, trigger=null, confirmed=false, lastStrong=-Infinity;
  function close(j) {
    if (first==null) return;
    if (confirmed && flag==="au12") {
      // Timestamp an established corner pull at the strong part of its rise.
      // The activation threshold and dwell time remain independent.
      // A quiet baseline distinguishes a new rise from a clipped plateau.
      const baseline=frames[first-1];
      const rising=baseline?.end===frames[first].time && Number.isFinite(baseline[field]) &&
        baseline[field]<mean(on,off);
      if (rising) while (first<trigger && frames[first][field]<.9*on) first++;
      if (rising && frames[j] && frames[j][field]==null && frames[j-1].end-frames[first].time<250 &&
          frames.slice(first,j).every(f=>f[field]<.7)) confirmed=false;
    }
    const startMs=frames[first].time, endMs=frames[j-1].end;
    if (confirmed) {
      intervals.push({startMs,endMs});
      for (let k=first;k<j;k++) frames[k][flag]=true;
    }
    first=trigger=null;
    confirmed=false;
  }
  for (const [i,f] of frames.entries()) {
    if (first!=null && frames[i-1].end!==f.time) close(i);
    let value=filtered(frames,i,field);
    // Avoid splitting an established pull on a shallow dip. Offer at most
    // 100 ms of support and never bridge a missing fit or a clear release.
    if (confirmed && flag==="au12" && value>=off*.6 && value<off &&
        f.time-frames[trigger].time>=minMs && f.time-lastStrong<=100) value=off;
    if (value!=null && value>=off && f[field]>=off) lastStrong=f.time;
    if (f.end<=f.time || !Number.isFinite(value) || value<(confirmed ? off : mean(on,off))) close(i);
    else if (!confirmed) {
      if (first==null) first=i;
      if (value>=on) {
        trigger??=i;
        confirmed=i-trigger>=2 && f.end-frames[trigger].time>=minMs;
        if (confirmed) {
          while (frames[trigger].time-frames[first].time>maxRiseMs && first<trigger) first++;
        }
      } else trigger=null;
    }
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

// Count each mouth event once, even when several cheek events intersect it.
// A positive overlap is sufficient. An incomplete view cannot prove absence.
function classify(au12, frames) {
  let i=0, withAU6=0, withoutAU6=0;
  const events=au12.map(({startMs,endMs})=>{
    while (i<frames.length && frames[i].time<startMs) i++;
    let observed=true, active=false;
    while (i<frames.length && frames[i].time<endMs) {
      const {smile}=frames[i++];
      if (smile===null) observed=false;
      if (smile) active=true;
    }
    if (active) withAU6++;
    else if (observed) withoutAU6++;
    return {startMs,endMs,withAU6:active || observed ? active : null};
  });
  const valid=withAU6+withoutAU6;
  return {events,withAU6,withoutAU6,valid,unknown:events.length-valid,
    proportion:valid ? withAU6/valid : null};
}

// Weak expression cues go to a separate review list. Compare the two
// signals with the preceding second of valid, contiguous measurements.
// A fixed low threshold on either channel alone fires on quiet faces.
function reviewSmiles(frames, cheek, settings, confirmed) {
  const extra=[];
  const cheekScale=cheek==="lift"?settings.liftOn:settings.cheekOn;
  let history=[], run=[];
  function finish() {
    if (!run.length) return;
    const startMs=run[0].time,endMs=run.at(-1).end;
    if (run.length>=4 && endMs-startMs>=160 &&
        !confirmed.some(e=>e.endMs+300>startMs && e.startMs<endMs+300)) {
      extra.push({startMs,endMs});
      for (const f of run) f.reviewSmile=true;
    }
    run=[];
  }
  for (const [i,f] of frames.entries()) {
    if (f.smile==null || frames[i-1]?.end!==f.time) {
      finish();
      history=[];
      if (f.smile==null) continue;
    }
    const mouth=filtered(frames,i,"mouthIntensity"), eye=filtered(frames,i,cheek)/cheekScale;
    while (history[0]?.time < f.time-1000) history.shift();
    const prior=history.filter(x=>x.time<=f.time-150);
    const support=!f.smile && mouth>=.3 && eye>=.65 && (mouth>=settings.mouthOn || eye>=1);
    if (support && (run.length || (prior.length>=5 && prior[0].time<=f.time-400 &&
        mouth-quantile(prior.map(x=>x.mouth),.4)>=.15 &&
        eye-quantile(prior.map(x=>x.eye),.4)>=.35))) {
      run.push(f);
    } else finish();
    history.push({time:f.time,mouth,eye});
  }
  finish();
  return extra;
}

export function estimateSmiles(observations, durationMs, options={}) {
  const settings={...expressionSettings,...options};
  const frames=observations.map((o,i)=>frame(o,observations[i+1],durationMs,settings));
  const eligible=frames.filter(f=>f.lower);
  // Some model bundles emit constant zero cheekSquint. A rare but sustained
  // response can cover less than 5% of a long clip, so use three samples.
  const channels=frames.map(f=>f.cheek).filter(Number.isFinite).sort((a,b)=>a-b);
  const dynamic=channels.length>=3 && (channels.at(-3)>=settings.cheekOn ||
    (channels.length>=6 && channels.at(-3)-channels[2]>.01));
  const ready=eligible.length>=settings.minBaseline && eligible.at(-1).time-eligible[0].time>=1000;
  const method=dynamic ? "cheekSquint" : ready ? "lower-lid proxy" : "unavailable";
  if (!dynamic) for (const f of frames) f.cheekQuality=ready ? f.lidQuality : null;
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
  const au12=episodes(frames,"mouthIntensity","au12",settings.mouthOn,settings.mouthOff,
    settings.mouthMs,settings.maxRiseMs);
  const cheekField=dynamic ? "cheek" : "lift";
  const au6=episodes(frames,cheekField,"au6",dynamic?settings.cheekOn:settings.liftOn,
    dynamic?settings.cheekOff:settings.liftOff,settings.cheekMs,settings.maxRiseMs);
  return describe(frames,method,au12,au6,settings);
}

function describe(frames,method,au12,au6,settings) {
  const cheekField=method==="cheekSquint"?"cheek":"lift";
  const synchrony=overlapActions(au12,au6);
  let mouthMs=0, cheekMs=0, jointMs=0;
  for (const f of frames) {
    const mouth=Number.isFinite(f.mouth), cheek=Number.isFinite(f[cheekField]);
    const ms=f.end-f.time;
    if (mouth) mouthMs+=ms;
    if (cheek) cheekMs+=ms;
    if (mouth && cheek) {
      jointMs+=ms;
      f.smile=f.au12 && f.au6;
    }
  }
  const smileReview=reviewSmiles(frames,cheekField,settings,synchrony);
  return {frames,method,au12,au6,synchrony,smile:synchrony,smileReview,mouthMs,cheekMs,jointMs,
    coactivation:classify(au12,frames)};
}

function reliableAction(s,key,minimum) {
  const box=s?.infant;
  return !s?.subjectMismatch && Array.isArray(box) && box.length===4 && box.every(score) &&
    box[2]>box[0] && box[3]>box[1] && score(s.actions?.[key]) && s.actions[key]>=minimum;
}

function sameTrack(a,b,maxStep=250) {
  const [l,t,r,bottom]=a.infant;
  const box=b.infant;
  return b.time>a.time && b.time-a.time<=maxStep &&
    box[0]<r && box[2]>l && box[1]<bottom && box[3]>t;
}

// A second model may follow the release of an already established action.
// Never create an onset, fill missing face measurements or cross a new event.
function supportedEnds(events,key,field,frames,samples) {
  let i=0,j=0;
  const strong=s=>reliableAction(s,key,.5);
  const off=field==="lift" ? expressionSettings.liftOff : expressionSettings.cheekOff;
  return events.map(({startMs,endMs},n)=>{
    while(i<samples.length && samples[i].time<endMs) i++;
    const a=samples[i-2],b=samples[i-1];
    if (!strong(a) || !strong(b) || a.time<startMs || !sameTrack(a,b) ||
        endMs-b.time>250) return {startMs,endMs};
    const limit=Math.min(endMs+700,events[n+1]?.startMs??Infinity);
    let last=endMs;
    while(j<frames.length && frames[j].time<endMs) j++;
    for(let k=i;k+1<samples.length;k++){
      const s=samples[k], next=samples[k+1].time;
      // The mouth can remain pulled after the cheek releases. Weak AU6
      // readings alone cannot prolong a measured return to baseline.
      if (!reliableAction(s,key,.35) || next>=limit ||
          next-s.time>250 || s.time-last>100 || !sameTrack(samples[k-1],s)) break;
      const weakCheek=key==="au6" && !strong(s);
      let p=j, at=last, residual=0, quietMs=0;
      while (p<frames.length && frames[p].time<next) {
        const f=frames[p++];
        if(f.time!==at || !Number.isFinite(f[field]) || f.end<=f.time) break;
        at=f.end;
        if(weakCheek) {
          // A weak sample needs repeated residual movement in its own
          // window. End after half a dwell at the local noise floor.
          if(f[field]>=off/3) {
            quietMs=0;
            if(f.time>=s.time) residual++;
          } else quietMs+=f.end-f.time;
          if(quietMs>=expressionSettings.cheekMs/2) break;
        }
      }
      if(weakCheek && residual<2) break;
      if(quietMs>=expressionSettings.cheekMs/2) { last=at; break; }
      if(at!==next) break;
      last=next;
      j=p;
    }
    return last===endMs ? {startMs,endMs} : {startMs,endMs:last,method:"assisted release"};
  });
}

// Count two observed cheek fragments once only if an independent AU6
// measurement supports continuity across a lost fit. Keep the original
// samples for durations, expression states and mouth/cheek overlap.
function cheekEpisodes(events,frames,field,samples) {
  const grouped=[], gaps=[];
  let fi=0, si=0;
  function supported(a,b) {
    const start=a.endMs, end=b.startMs, gap=end-start;
    if (a.unobservedMs || gap<=0 || gap>1500 || gap>(start-a.startMs)+(b.endMs-end)) return false;
    while(fi<frames.length && frames[fi].time<start) fi++;
    let at=start;
    for(let i=fi;i<frames.length && frames[i].time<end;i++) {
      const f=frames[i];
      if(f.time!==at || f.end<=at || f[field]!=null) return false;
      at=f.end;
    }
    if(at!==end) return false;
    // Require two confident anchors at each edge, and continuing support
    // inside the gap. One missing 5 Hz sample at a time is allowed.
    const from=Math.max(a.startMs,start-450), to=Math.min(b.endMs,end+450);
    while(si<samples.length && samples[si].time<from) si++;
    let before=0, inside=0, after=0, last=null, missing=false, skipped=0;
    for(let i=si;i<samples.length && samples[i].time<to;i++) {
      const s=samples[i], au=s.actions?.au6;
      if (s.subjectMismatch) return false;
      if (!s.infant && !s.actions && !missing) { missing=true; skipped++; continue; }
      if (!reliableAction(s,"au6",.5) || (last && !sameTrack(last,s,450))) return false;
      missing=false;
      if(s.time<start) before+=Number(au>=.7);
      else if(s.time>=end) after+=Number(au>=.7);
      else inside++;
      last=s;
    }
    if (before<2 || after<2 || inside<Math.max(1,Math.ceil(gap/400))) return false;
    // An interrupted cheek track can still anchor an independently
    // supported mouth pull. Only join cheeks if the gap is no longer
    // than an observed flank and the second model dropped out at most once.
    return {join:skipped<=1 && gap<=Math.max(start-a.startMs,b.endMs-end)};
  }
  for(const next of events) {
    const prev=grouped.at(-1), link=prev && supported(prev,next);
    if(link) gaps.push({before:prev,after:next});
    if(link?.join) {
      grouped[grouped.length-1]={startMs:prev.startMs,endMs:next.endMs,
        unobservedMs:next.startMs-prev.endMs,method:"PyAFAR-supported grouping"};
    } else grouped.push(next);
  }
  return {grouped,gaps};
}

// A lost fit may split both actions. Require an independently supported
// cheek link and AU12 evidence on both sides and inside the same gap.
// Use only the measured fragments for overlap, duration and frame state.
function mouthEpisodes(events,gaps,frames,samples) {
  const grouped=[];
  let fi=0, si=0, ci=0;
  function supported(a,b) {
    const start=a.endMs, end=b.startMs, gap=end-start;
    if (a.unobservedMs || gap<=0 || gap>1500 || gap>(start-a.startMs)+(b.endMs-end)) return 0;
    while(ci<gaps.length && gaps[ci].after.startMs<=start) ci++;
    const pair=gaps[ci];
    // Both mouth fragments must overlap the corresponding measured cheek
    // fragments. The mouth interruption must fit inside the cheek gap.
    if (!pair || a.startMs>=pair.before.endMs || pair.before.endMs>start ||
        end>pair.after.startMs || pair.after.startMs>=b.endMs) return 0;
    while(fi<frames.length && frames[fi].time<start) fi++;
    let at=start, missing=0, low=0;
    for(let i=fi; i<frames.length && frames[i].time<end; i++) {
      const f=frames[i];
      if (f.time!==at || f.end<=at) return 0;
      if(f.mouthIntensity==null) missing+=f.end-at;
      else if(!Number.isFinite(f.mouthIntensity)) return 0;
      low=f.mouthIntensity!=null && f.mouthIntensity<expressionSettings.mouthOff ? low+f.end-at : 0;
      if(low>=expressionSettings.mouthMs) return 0;
      at=f.end;
    }
    if(at!==end || missing<gap*.75) return 0;
    const from=Math.max(a.startMs,start-450), to=Math.min(b.endMs,end+450);
    while(si<samples.length && samples[si].time<from) si++;
    let before=0, during=0, after=0, positive=false, last=null;
    for(let i=si;i<samples.length && samples[i].time<to;i++) {
      const s=samples[i], au=s.actions?.au12;
      if(s.subjectMismatch) return 0;
      if(!s.infant && !s.actions) continue;
      if(!s.infant || !score(au) || au<.2 || (last!=null && s.time-last>450)) return 0;
      if(s.time<start) before+=Number(au>=.7);
      else if(s.time>=end) after+=Number(au>=.7);
      else {
        during++;
        if(au>=.5) positive=true;
      }
      last=s.time;
    }
    return before>=2 && after>=2 && positive && during>=Math.ceil(gap/400) ? missing : 0;
  }
  for(const e of events) {
    const prev=grouped.at(-1), gap=prev && supported(prev,e);
    if(gap) grouped[grouped.length-1]={startMs:prev.startMs,endMs:e.endMs,
      unobservedMs:gap,method:"PyAFAR-supported mouth grouping"};
    else grouped.push(e);
  }
  return grouped;
}

// A blink can interrupt a bilateral rise just before it meets the dwell
// requirement. Estimate only the onset of a confirmed episode. The lead-in
// and blink stay out of measured duration, frame flags and smile overlap.
function blinkOnsets(events,frames,samples) {
  const {liftOn,maxBlink,cheekMs}=expressionSettings;
  let i=0, j=0;
  return events.map(event=>{
    const onset=event.startMs;
    while(i<frames.length && frames[i].time<onset) i++;
    if(frames[i]?.time!==onset || !(frames[i].lift>=liftOn)) return event;
    let first=i, blink=false;
    while(first>0 && frames[first-1].lift==null) {
      const f=frames[--first];
      if(f.end!==frames[first+1].time || !score(f.blink) || onset-f.time>300) return event;
      if(f.blink>=maxBlink) blink=true;
    }
    if(!blink) return event;
    const gap=frames[first].time;
    let start=first;
    while(start>0 && !frames[start-1].au6 && frames[start-1].lift>=liftOn &&
          frames[start-1].end===frames[start].time && gap-frames[start-1].time<=cheekMs) start--;
    // Allow half a frame of timestamp quantization, never a lone spike.
    if(first-start<3 || gap-frames[start].time+(frames[start].end-frames[start].time)/2<cheekMs)
      return event;
    while(j<samples.length && samples[j].time<onset) j++;
    const a=samples[j-1], b=samples[j];
    if(!reliableAction(a,"au6",.5) || !reliableAction(b,"au6",.5) ||
        a.time<gap || b.time>=event.endMs || !sameTrack(a,b)) return event;
    const startMs=frames[start].time;
    return {...event,startMs,observedStartMs:onset,method:"blink onset estimate",
      unobservedMs:(event.unobservedMs??0)+onset-startMs};
  });
}

// Always start from the immutable worker result, including when switching
// targets, replacing a scene pass, or finishing movement analysis.
export function expressionReview(raw,scene,profile) {
  const crop=profile?.validMs>0 && !raw.jointMs ? profile : null;
  const samples=scene?.mode==="camera" || (scene?.mode==="visible" && scene.subjectChecked) ?
    scene.samples : null;
  if(!crop && !samples?.length) return raw;
  const frames=raw.frames.map(f=>({...f,reviewSmile:false,smile:null}));
  const use=(key,field)=>{
    const events=samples ? supportedEnds(raw[key],key,field,frames,samples) : raw[key];
    let i=0;
    for(const f of frames) {
      while(i<events.length && events[i].endMs<=f.time) i++;
      f[key]=i<events.length && events[i].startMs<=f.time;
    }
    return events;
  };
  const mouth=use("au12","mouthIntensity"), cheek=use("au6",raw.method==="cheekSquint"?"cheek":"lift");
  const out=describe(frames,raw.method,mouth,cheek,expressionSettings);
  out.mode=raw.mode;
  if (samples?.length && cheek.length>=2) {
    const {grouped,gaps}=cheekEpisodes(cheek,frames,raw.method==="cheekSquint"?"cheek":"lift",samples);
    if(grouped.length<cheek.length) {
      out.cheekSamples=cheek;
      out.au6=grouped;
    }
    if(gaps.length) {
      const pulls=mouthEpisodes(mouth,gaps,frames,samples);
      if(pulls.length<mouth.length) {
        out.mouthSamples=mouth;
        out.au12=pulls;
        out.coactivation=classify(pulls,frames);
      }
    }
  }
  if (samples?.length && raw.method==="lower-lid proxy") {
    out.au6=blinkOnsets(out.au6,frames,samples);
    if(out.au6.some(e=>e.observedStartMs!=null)) out.cheekSamples=cheek;
  }
  if (crop) {
    out.smileReview=crop.candidates;
    out.reviewMs=crop.validMs;
    let i=0;
    for(const f of frames) {
      while(i<crop.candidates.length && crop.candidates[i].endMs<=f.time) i++;
      if(i<crop.candidates.length && crop.candidates[i].startMs<=f.time) f.profileCandidate=true;
    }
  }
  return out;
}
