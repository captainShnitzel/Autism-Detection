import {compareIntervals} from "./intervals.mjs";
import {estimateSmiles} from "./smiles.mjs";

export const measures = {
  gaze:"Gaze toward reference", smile:"Combined smile candidate", au12:"AU12 · mouth estimate",
  au6:"AU6 · eye-region estimate", synchrony:"AU12 + AU6 overlap",
  reach:"Possible reach", gesture:"Possible gesture",
};
export const totalMs = events => events.reduce((n,e)=>n+e.endMs-e.startMs,0);

export function clinicalReview(track, gazeResult, limbs=track.limbs) {
  const expressions=estimateSmiles(track.observations, gazeResult.durationMs);
  const {mouthMs,cheekMs,jointMs,au12,au6,synchrony,smile}=expressions;
  const events={gaze:gazeResult.intervals, smile, au12, au6, synchrony,
    reach:limbs?.reach ?? null, gesture:limbs?.gesture ?? null};
  const coverage={gaze:gazeResult.observableMs,au12:mouthMs,au6:cheekMs,
    smile:jointMs,synchrony:jointMs,reach:limbs?.trackedMs,gesture:limbs?.trackedMs};
  return {durationMs:gazeResult.durationMs, expressions, events, coverage};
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
export function scoreMeasure(predictions, references, durationMs, toleranceMs=250) {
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
  if (pointOnly) return {points,pointOnly,labels,stop:null};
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

export function scoreReview(review, references, calibrated=false) {
  const scores={};
  for (const key of Object.keys(measures)) {
    if (key==="gaze" && calibrated) continue;
    const score=scoreMeasure(review.events[key]??[],references?.[key],review.durationMs);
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
    for (const e of review.events[key]??[]) rows.push([key,"estimate",e.startMs,e.endMs,e.endMs-e.startMs,
      e.lagMs,e.side,e.peakMs,e.unobservedMs,review.coverage[key],review.expressions.method,reference]);
    const score=scores[key];
    if (!score) continue;
    if (!score.labels.length) rows.push([key,"manual_na"]);
    for (const e of score.labels) rows.push([key,"manual",e.startMs,e.endMs,
      e.endMs==null?null:e.endMs-e.startMs]);
  }
  return [["measure","source","start_ms","end_ms","span_ms","au6_minus_au12_onset_ms",
    "arm","peak_ms","unobserved_within_window_ms","coverage_ms","au6_method","gaze_reference"],
    rows.map(row=>Array.from({length:12},(_,i)=>row[i]??null))];
}

export function expressionCsv(track,review) {
  const cols=["smileLeft","smileRight","cheekLeft","cheekRight","blinkLeft","blinkRight"];
  return [["time_ms","end_ms","fit_source",...cols,"mouth_mean","bilateral_lid_lift_eye_widths",
    "au6_method","au12_estimate","au6_estimate","overlap","combined_candidate"],
    review.expressions.frames.map((f,i)=>{
      const e=track.observations[i].expression;
      const a=f.mouth==null?null:f.au12;
      const b=(review.expressions.method==="cheekSquint" ? f.cheek : f.lift)==null?null:f.au6;
      const ok=a!=null && b!=null;
      return [f.time,f.end,e?.source,...cols.map(k=>e?.[k]),f.mouth,f.lift,review.expressions.method,
        a,b,ok?a&&b:null,ok?review.events.smile.some(s=>s.startMs<=f.time&&f.time<s.endMs):null];
    })];
}
