// Scene evidence for optional camera assistance and independent model comparisons.
// All thresholds are engineering defaults. Never use labels when forming events.
import {frameAt} from "./overlay.mjs";
import {overlapActions} from "./smiles.mjs";
import {totalMs} from "./clinical.mjs";

export const modelMeasures = ["gaze", "smile", "au12", "au6"];
const validScore = s => Number.isFinite(s) && s >= 0 && s <= 1;
const inside = ({x,y}, [l,t,r,b], pad) =>
  x>=l-pad*(r-l) && x<=r+pad*(r-l) && y>=t-pad*(b-t) && y<=b+pad*(b-t);

export function sceneEvidence(row, mode, cameraMinimum=.80) {
  const {infant, caregiver, target} = row;
  if (!infant || !target || ![target.inFrame,target.x,target.y,target.peak].every(validScore))
    return null;
  if (mode==="visible") {
    if (!caregiver || target.inFrame<.60 || target.peak<.15) return null;
    // Allow for heatmap grid resolution around the face. A narrow band just
    // outside the acceptance region is ambiguous, not an observed departure.
    if (inside(target,caregiver,.25)) return "toward";
    if (!inside(target,caregiver,.50)) return "away";
  } else if (mode==="camera" && target.inFrame>=cameraMinimum && target.peak>=.15 &&
             !inside(target,infant,.35)) {
    // An in-frame target can compete with the camera. Out of frame is not
    // specific to a person, so it can never add a toward-camera observation.
    return "away";
  }
  return null;
}

// A measured value is held for one sample period plus timestamp jitter at most.
// Only runs supported by at least two successive samples qualify.
function runs(cells, key, value, required=2) {
  const list=[];
  let run=null;
  for (const c of cells) {
    if (c[key]!==value) { run=null; continue; }
    if (run?.endMs!==c.time) run={startMs:c.time,endMs:c.end,count:0};
    run.endMs=c.end;
    if (++run.count===required) list.push(run);
  }
  return list.map(({startMs,endMs})=>({startMs,endMs}));
}

function subtract(source, cuts) {
  let i=0;
  const result=[];
  for (const {startMs,endMs} of source) {
    let from=startMs;
    while (i<cuts.length && cuts[i].endMs<=from) i++;
    for (let j=i;j<cuts.length && cuts[j].startMs<endMs;j++) {
      if (cuts[j].startMs>from) result.push({startMs:from,endMs:cuts[j].startMs});
      from=Math.max(from,cuts[j].endMs);
    }
    if (from<endMs) result.push({startMs:from,endMs});
  }
  return result;
}

function merge(items) {
  const output=[];
  for (const {startMs,endMs} of [...items].sort((a,b)=>a.startMs-b.startMs)) {
    if (output.length && startMs<=output.at(-1).endMs)
      output.at(-1).endMs=Math.max(output.at(-1).endMs,endMs);
    else output.push({startMs,endMs});
  }
  return output;
}

function validate(pass, durationMs) {
  const {mode, samples, stepMs}=pass;
  if (!["camera","visible"].includes(mode) || stepMs!==200 || !samples?.length)
    throw Error("Expected a 5 Hz model run.");
  samples.forEach((s,i)=>{
    if (!Number.isSafeInteger(s.time) || s.time<0 || s.time>=durationMs ||
        (i && s.time<=samples[i-1].time)) throw Error("Invalid model timestamps.");
  });
}

const sampleEnd=(pass,i,duration)=>Math.min(duration,pass.samples[i+1]?.time??duration,
  pass.samples[i].time+pass.stepMs+50);

function matchingRun(pass, track, durationMs) {
  if (!pass || (pass.backend!=null && pass.backend!=="pyafar") || pass.durationMs!==durationMs ||
      pass.frames!==track.gaze.length || !Array.isArray(pass.samples)) return false;
  try { validate(pass,durationMs); } catch { return false; }
  const times=new Set(track.gaze.map(row=>row[0]));
  return pass.samples.every(s=>times.has(s.time));
}

function sameSubject(s,track,index) {
  const i=track?.indices?.indexOf(1)??-1, face=track?.samples?.[index];
  if (i<0 || face?.[0]!==s.time || !Array.isArray(s.infant) ||
      s.infant.length!==4 || !s.infant.every(validScore)) return false;
  const x=face[i*2+1], y=face[i*2+2];
  return validScore(x) && validScore(y) && inside({x,y},s.infant,.20);
}

// Changing the gaze reference does not change a facial action. In scenes
// with two roles the primary track must identify the marked infant first.
export function expressionPass(pass,track,durationMs) {
  if (!matchingRun(pass,track,durationMs)) return null;
  if (pass.mode==="camera") return pass;
  const indices=new Map(track.gaze.map((row,i)=>[row[0],i]));
  const samples=pass.samples.map(s=>sameSubject(s,track,indices.get(s.time)) ? s :
    {...s,actions:null,subjectMismatch:true});
  return samples.some(s=>s.actions) ? {...pass,samples,subjectChecked:true} : null;
}

// Only a sustained alternative on-screen target can challenge a camera look.
// Visible-caregiver and mismatched passes never override a fixed reference.
export function competingTargets(pass, track, durationMs) {
  if (pass?.mode!=="camera" || pass.expressionsOnly || !matchingRun(pass,track,durationMs)) return null;
  // Start from two strong readings. A weaker target needs either a return
  // to strong evidence at the next sample or a separate, off-axis eye vote.
  // The eye vote can only extend the last sample, never start a new run.
  let strong=0, through=-1;
  const cells=pass.samples.map((s,i)=>{
    if (s.time!==through) strong=0;
    const end=sampleEnd(pass,i,durationMs);
    through=end;
    let gaze=sceneEvidence(s,"camera");
    if (gaze==="away") strong++;
    else if (strong>=2 && sceneEvidence(s,"camera",.60)==="away") {
      const next=pass.samples[i+1];
      const confirmed=next?.time===end && sceneEvidence(next,"camera")==="away";
      if (confirmed || mobileVote(s,"camera")===false) gaze="away";
      if (!confirmed) strong=0;
    } else strong=0;
    return {time:s.time,end,gaze};
  });
  return runs(cells,"gaze","away");
}

export function modelReview(pass, base) {
  const {mode, samples}=pass, {durationMs}=base;
  validate(pass,durationMs);
  const cells=samples.map((s,i)=>{
    const end=sampleEnd(pass,i,durationMs);
    const action=k=>s.infant && validScore(s.actions?.[k]) ? s.actions[k]>=.5 : null;
    return {time:s.time, end, gaze:sceneEvidence(s,mode), au6:action("au6"),au12:action("au12")};
  });
  const au12=runs(cells,"au12",true), au6=runs(cells,"au6",true);
  const smile=overlapActions(au12,au6);
  const observed=(...keys)=>cells.reduce((t,c)=>t+(keys.every(k=>c[k]!=null)?c.end-c.time:0),0);
  const joint=observed("au12","au6");
  const competing=runs(cells,"gaze","away");
  let gaze=runs(cells,"gaze","toward");
  let away=competing;
  let gazeMs=totalMs(gaze)+totalMs(away);
  if (mode==="camera") {
    gaze=subtract(base.intervals,competing);
    const inferred=(base.frames??[]).filter(f=>f.inferred && f.kind==="away")
      .map(f=>({startMs:f.time,endMs:f.end}));
    away=merge([...subtract(base.spans.filter(s=>s.kind==="away"),inferred),...competing]);
    gazeMs=totalMs(gaze)+totalMs(away);
  }
  return {durationMs, events:{gaze,au6,au12,smile,synchrony:smile}, away, competing,
    coverage:{gaze:gazeMs,au6:observed("au6"),au12:observed("au12"),smile:joint,synchrony:joint},
    stats:{samples:cells.length, infant:samples.filter(s=>s.infant).length,
      caregiver:samples.filter(s=>s.caregiver).length, predictions:samples.filter(s=>s.target).length}};
}

// Each model casts one vote per sampled instant. No interpolation, borrowing
// votes from adjacent timestamps, or substituting another action unit.
export function majority(a,b,c) {
  for (const v of [true,false]) if ([a,b,c].filter(x=>x===v).length>=2) return v;
  return null;
}

function boolGaze(kind) {
  return kind==="toward" ? true : kind==="away" ? false : null;
}

// A projected direction is a cue to a visible face, not proof of fixation.
// The angle is measured in display pixels, not the normalized image square.
export function projectedVote(s, dx, dy) {
  if (!s.infant || !s.caregiver || !(s.aspect>0) ||
      !Number.isFinite(dx+dy) || Math.hypot(dx,dy)<.25) return null;
  const [x,y,r,b]=s.infant, [l,t,u,v]=s.caregiver;
  const tx=(l+u-x-r)*s.aspect/2, ty=(t+v-y-b)/2;
  const radius=Math.hypot((u-l)*s.aspect,v-t)/2;
  if (Math.hypot(tx,ty)<=radius) return null;
  const separation=Math.abs(Math.atan2(dx*ty-dy*tx,dx*tx+dy*ty))*180/Math.PI;
  const cone=Math.atan2(radius,Math.hypot(tx,ty))*180/Math.PI;
  return separation<=cone+12 ? true : separation>=cone+30 ? false : null;
}

export function mobileVote(s,mode) {
  if (!s.infant || !Number.isFinite(s.mobile?.yaw) || !Number.isFinite(s.mobile?.pitch)) return null;
  const yaw=s.mobile.yaw*Math.PI/180, pitch=s.mobile.pitch*Math.PI/180;
  if (mode==="visible") return projectedVote(s,-Math.sin(yaw)*Math.cos(pitch),-Math.sin(pitch));
  const d=Math.acos(Math.cos(yaw)*Math.cos(pitch))*180/Math.PI;
  return d<=20 ? true : d>=27 ? false : null;
}

function actionVotes(action) {
  const yes=k=>validScore(action?.[k]) ? action[k]>=.5 : null;
  const au12=yes("au12"), au6=yes("au6");
  return {au12,au6,smile:au12==null || au6==null ? null : au12 && au6};
}

function originalVotes(s,pass,base,track,frame) {
  const empty={gaze:null,au12:null,au6:null,smile:null};
  if (!frame || frame.time!==s.time || !s.infant) return empty;
  const visible=pass.mode==="visible";
  let gaze=frame.inferred ? null : boolGaze(frame.kind);
  if (visible) {
    if (!sameSubject(s,track,frame.index)) return empty;
    const vector=frame.motion?.gazeVector;
    gaze=!frame.inferred && vector ? projectedVote(s,vector[0],-vector[1]) : null;
  }
  const e=frameAt(base.expressions?.frames,s.time);
  if (e?.time!==s.time) return {...empty,gaze};
  const cheek=base.expressions.method==="cheekSquint" ? e.cheek : e.lift;
  return {gaze, au12:Number.isFinite(e.mouth)?e.au12:null,
    au6:Number.isFinite(cheek)?e.au6:null, smile:e.smile??null};
}

export function voteReview(pass,base,track) {
  const {durationMs}=base;
  validate(pass,durationMs);
  const byTime=new Map(base.frames.map((f,index)=>[f.time,index]));
  const cells=pass.samples.map((s,i)=>{
    const index=byTime.get(s.time);
    if (index==null) throw Error("Model sample does not match a source frame.");
    const original=originalVotes(s,pass,base,track,{...base.frames[index],index});
    const primary=actionVotes(s.infant?s.actions:null), secondary=actionVotes(s.infant?s.libre:null);
    const votes={gaze:[original.gaze,boolGaze(sceneEvidence(s,pass.mode)),mobileVote(s,pass.mode)]};
    for (const k of ["au12","au6","smile"]) votes[k]=[original[k],primary[k],secondary[k]];
    const cell={time:s.time,end:sampleEnd(pass,i,durationMs),votes};
    for (const k of modelMeasures) cell[k]=majority(...votes[k]);
    return cell;
  });
  return sampledReview(cells,durationMs);
}

// Reuse identical timestamp windows and interval grouping for per-voter
// controls. This isolates the effect of voting from the reduced sample rate.
export function voterReview(vote,index) {
  if (![0,1,2].includes(index)) throw Error("Unknown voter.");
  return sampledReview(vote.cells.map(({time,end,votes})=>{
    const row={time,end};
    for (const k of modelMeasures) row[k]=votes[k][index];
    return row;
  }),vote.durationMs);
}

function sampledReview(cells,durationMs) {
  const events={}, coverage={};
  for (const k of modelMeasures) {
    // Preserve even isolated decisions in both the vote and its controls.
    events[k]=runs(cells,k,true,1);
    coverage[k]=cells.reduce((t,c)=>t+(c[k]==null?0:c.end-c.time),0);
  }
  return {durationMs,events,coverage,cells,away:runs(cells,"gaze",false,1)};
}
