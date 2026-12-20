import {compareIntervals} from "./intervals.mjs";
import {compareEvents,defaultIntervalToleranceMs} from "./validation.mjs";
import {gazeSummary} from "./gaze-summary.mjs";
import {estimateSmiles, expressionLabels, expressionState, mouthOnlyMs, overallSmiles} from "./smiles.mjs";

export const measures = {
  gaze:"Gaze toward reference", smile:"Smiles including partial", au12:"AU12 · mouth estimate",
  au6:"AU6 · eye-region estimate", synchrony:"AU12 + AU6 overlap",
  smileReview:"Candidate signals", reach:"Possible reach",
  caregiverReach:"Toward caregiver · subset", gesture:"Possible gesture",
};
export const totalMs = events => events.reduce((n,e)=>n+e.endMs-e.startMs,0);

export function clinicalReview(track, gazeResult, limbs=track.limbs) {
  const expressions=gazeResult.expressions ?? estimateSmiles(track.observations, gazeResult.durationMs);
  const {mouthMs,cheekMs,jointMs,au12,au6,synchrony}=expressions;
  const smiles=overallSmiles(expressions);
  const events={gaze:gazeResult.lookEvents??gazeResult.intervals, smile:smiles.events, au12, au6, synchrony,
    smileReview:expressions.smileReview??[], caregiverReach:limbs?.caregiverReach??null,
    reach:limbs?.reach ?? null, gesture:limbs?.gesture ?? null};
  const coverage={gaze:gazeResult.observableMs,au12:mouthMs,au6:cheekMs,
    smile:smiles.validMs,synchrony:jointMs,smileReview:expressions.reviewMs??jointMs,reach:limbs?.trackedMs,
    caregiverReach:limbs?.caregiverMs,gesture:limbs?.gestureMs??limbs?.trackedMs};
  const action = (events, validMs) => ({
    count:validMs ? events.length : null, validMs,
    perMinute:validMs ? events.length * 60000 / validMs : null,
  });
  const summary = {
    gaze:gazeSummary(gazeResult), au12:action(au12, mouthMs), au6:action(au6, cheekMs),
    smileMs:smiles.validMs ? smiles.durationMs : null, combinedMs:jointMs ? totalMs(synchrony) : null,
    jointMs, mouthOnlyMs:mouthOnlyMs(expressions),
    coactivation:expressions.coactivation,
    counts:Object.fromEntries(Object.keys(measures).map(k=>[k,coverage[k]?events[k]?.length??null:null])),
  };
  return {durationMs:gazeResult.durationMs, expressions, events, coverage, summary,
    gazeSamples:gazeResult.intervals, smileSamples:smiles.samples};
}

function merge(events, stop) {
  const result=[];
  for (const {startMs,endMs} of [...events].sort((a,b)=>a.startMs-b.startMs)) {
    if (startMs>=stop || endMs<=startMs) continue;
    const end=Math.min(stop,endMs), last=result.at(-1);
    if (last && last.endMs>=startMs) last.endMs=Math.max(last.endMs,end);
    else result.push({startMs,endMs:end});
  }
  return result;
}

// Compare positive time on the full labeled timeline. Unobserved reference
// positives remain misses. A point with no end censors duration scoring from
// that point onward. Never fabricate an interval to the end of the recording.
export function scoreMeasure(predictions, references, durationMs, toleranceMs=defaultIntervalToleranceMs) {
  if (references==null || predictions==null) return null;
  const labels=references.map(([a,b])=>{
    const startMs=Math.round(1000*a), endMs=b==null ? null : Math.round(1000*b);
    if (!Number.isSafeInteger(startMs) || startMs<0 || startMs>=durationMs ||
      (b!=null && (!Number.isSafeInteger(endMs) || endMs<=startMs || endMs>durationMs)))
      throw Error("Reference outside this clip or invalid duration. Check the selected row.");
    return {startMs,endMs};
  });
  const points=labels.filter(s=>s.endMs==null).map(({startMs})=>({startMs,
    nearestMs:predictions.reduce((best,p)=>{
      const at=p.peakMs ?? p.startMs;
      return best==null || Math.abs(at-startMs)<Math.abs(best-startMs) ? at : best;
    },null)}));
  const stop=points.reduce((t,p)=>Math.min(t,p.startMs),durationMs);
  const complete=labels.filter(s=>s.endMs!=null);
  const pointOnly=points.length>0 && !complete.length;
  if (pointOnly) {
    const pointMatches=compareEvents(predictions.map(p=>({startMs:p.peakMs??p.startMs})),
      points.map(p=>p.startMs),toleranceMs);
    return {points,pointOnly,labels,stop:null,pointMatches};
  }
  const ref=merge(complete,stop), actual=merge(predictions,stop);
  let sharedMs=0,i=0,j=0;
  while (i<ref.length && j<actual.length) {
    const a=ref[i], b=actual[j];
    sharedMs+=Math.max(0,Math.min(a.endMs,b.endMs)-Math.max(a.startMs,b.startMs));
    if (a.endMs<=b.endMs) i++;
    if (b.endMs<=a.endMs) j++;
  }
  const referenceMs=totalMs(ref), predictedMs=totalMs(actual);
  const unionMs=referenceMs+predictedMs-sharedMs;
  const matches=compareIntervals(actual,ref.map(e=>[e.startMs,e.endMs]),toleranceMs,[],durationMs);
  return {labels,points,pointOnly,stop,referenceMs,predictedMs,sharedMs,unionMs,
    iou:unionMs ? sharedMs/unionMs : null, matches};
}

export function measuredEvents(review,key) {
  if (key==="gaze") return review.gazeSamples;
  if (key==="smile") return review.smileSamples;
  if (key==="au6") return review.expressions?.cheekSamples;
  if (key==="au12") return review.expressions?.mouthSamples;
  if (key==="reach" && review.events.reach?.some(e=>e.gapStartMs!=null)) {
    const fragments=review.events.reach.flatMap(e=>e.gapStartMs==null ? [e] : [
      {startMs:e.startMs,endMs:e.gapStartMs},{startMs:e.gapEndMs,endMs:e.endMs},
    ]);
    return merge(fragments,review.durationMs);
  }
  return null;
}

export function scoreReview(review, references, calibrated=false) {
  const scores={};
  for (const key of Object.keys(measures)) {
    if (key==="gaze" && calibrated) continue;
    const score=scoreMeasure(review.events[key]??[],references?.[key],review.durationMs);
    const samples=measuredEvents(review,key);
    if (score?.matches && samples && review.events[key].some(e=>e.unobservedMs)) {
      const observed=scoreMeasure(samples,references[key],review.durationMs);
      const bounds=merge(score.labels.filter(e=>e.endMs!=null),score.stop).map(e=>[e.startMs,e.endMs]);
      score.matches=compareIntervals(merge(review.events[key],score.stop),bounds,score.matches.toleranceMs,[],
        review.durationMs,samples);
      for(const k of ["sharedMs","unionMs","predictedMs","iou"]) score[k]=observed[k];
    }
    if (key==="smile" && score?.matches && review.coverage.smile) {
      // A separate one-to-one presence score leaves the project timing test intact.
      // All boundaries are within one clip. Only real samples can earn credit.
      const bounds=merge(score.labels.filter(e=>e.endMs!=null),score.stop).map(e=>[e.startMs,e.endMs]);
      score.overlapMatches=compareIntervals(merge(review.events.smile,score.stop),bounds,
        review.durationMs,[],review.durationMs,samples);
    }
    if (score && !review.coverage[key]) {
      // Retain manual rows for review even before an optional detector runs.
      const {labels,points,pointOnly,referenceMs,stop}=score;
      scores[key]={labels,points,pointOnly,referenceMs,stop,unscored:true};
    } else scores[key]=score;
  }
  return scores;
}

export function eventCsv(review,scores,reference) {
  const rows=[];
  for (const key of Object.keys(measures)) {
    for (const [i,e] of (review.events[key]??[]).entries()) {
      const overlap = key === "au12" ? review.summary.coactivation.events[i].withAU6 : undefined;
      rows.push([key,"estimate",e.startMs,e.endMs,e.endMs-e.startMs,
        e.lagMs,e.side,e.peakMs,e.unobservedMs,review.coverage[key],review.expressions.method,reference,
        overlap === null ? "unknown" : overlap,e.method,e.towardCaregiver,e.evidence?.join(" / "),
        key==="smile" ? e.endMs-e.startMs-(e.unobservedMs??0) : null,
        e.observedStartMs,e.gapStartMs,e.gapEndMs]);
    }
    const score=scores[key];
    if (!score) continue;
    if (!score.labels.length) rows.push([key,"manual_na"]);
    for (const e of score.labels) rows.push([key,"manual",e.startMs,e.endMs,
      e.endMs==null?null:e.endMs-e.startMs]);
  }
  const columns=["measure","source","start_ms","end_ms","span_ms","au6_minus_au12_onset_ms",
    "arm","peak_ms","unobserved_within_window_ms","coverage_ms","au6_method","gaze_reference","au12_with_au6","motion_method","toward_caregiver",
    "smile_evidence","measured_smile_ms","observed_start_ms","gap_start_ms","gap_end_ms"];
  return [columns,rows.map(row=>Array.from({length:columns.length},(_,i)=>row[i]??null))];
}

export function expressionCsv(track,review) {
  const cols=["smileLeft","smileRight","cheekLeft","cheekRight","blinkLeft","blinkRight"];
  return [["time_ms","end_ms","fit_source",...cols,"mouth_mean","bilateral_lid_lift_eye_widths",
    "au6_method","au12_estimate","au6_estimate","overlap","combined_candidate",
    "au12_intensity","au12_quality","au6_quality","display_state","overall_smile"],
    review.expressions.frames.map((f,i)=>{
      const e=track.observations[i].expression;
      const a=f.mouth==null?null:f.au12;
      const b=(review.expressions.method==="cheekSquint" ? f.cheek : f.lift)==null?null:f.au6;
      const ok=a!=null && b!=null;
      const state=expressionState(f);
      return [f.time,f.end,e?.source,...cols.map(k=>e?.[k]),f.mouth,f.lift,review.expressions.method,
        a,b,ok?a&&b:null,f.smile,f.mouthIntensity,f.mouthQuality,f.cheekQuality,
        expressionLabels[state],state==="uncertain" ? null : state!=="absent"];
    })];
}

export function clinicalSummaryCsv(review, reference, version) {
  const {gaze, au12, au6, jointMs, smileMs, combinedMs, coactivation:c} = review.summary;
  return [[
    "review_version","duration_ms","gaze_reference","valid_gaze_ms","toward_ms","gaze_returns",
    "toward_seconds_per_valid_minute","returns_per_valid_minute",
    "au12_valid_ms","au12_events","au12_per_valid_minute",
    "au6_valid_ms","au6_events","au6_per_valid_minute","au6_method",
    "joint_valid_ms","possible_smile_ms","au12_with_au6","au12_without_au6",
    "au12_overlap_unknown","au12_evaluable","coactivation_proportion","mouth_only_ms",
    "combined_smiles","review_smiles","reaches","reaches_toward_caregiver","gestures",
    "reach_valid_ms","caregiver_valid_ms","gesture_valid_ms","overall_smiles","overall_smile_ms","overall_smile_valid_ms",
  ], [[
    version,review.durationMs,reference,gaze.validMs,gaze.validMs ? gaze.towardMs : null,
    gaze.validMs ? gaze.returns : null,gaze.towardSecondsPerMinute,gaze.returnsPerMinute,
    au12.validMs,au12.count,au12.perMinute,au6.validMs,au6.count,au6.perMinute,review.expressions.method,
    jointMs,combinedMs,c.withAU6,c.withoutAU6,c.unknown,c.valid,c.proportion,review.summary.mouthOnlyMs,
    ...["synchrony","smileReview","reach","caregiverReach","gesture"].map(k=>review.summary.counts?.[k]??null),
    review.coverage?.reach??null,review.coverage?.caregiverReach??null,review.coverage?.gesture??null,
    review.summary.counts.smile,smileMs,review.coverage?.smile??null,
  ]]];
}
