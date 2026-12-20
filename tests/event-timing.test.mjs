import test from "node:test";
import assert from "node:assert/strict";
import {estimateSmiles,expressionReview,overallSmiles} from "../web/smiles.mjs";
import {clinicalReview,eventCsv,scoreReview} from "../web/clinical.mjs";
import {movementReview} from "../web/movement.mjs";
import {reviewLabels} from "../web/overlay.mjs";

const span=(startMs,endMs)=>({startMs,endMs});
const sample=time=>({time,infant:[.1,.1,.6,.6],actions:{au6:.8,au12:.8}});
const face=(time,value)=>({timestamp_ms:time,head:{source:"face_mesh",yaw_deg:0,pitch_deg:0},
  expression:{smileLeft:value,smileRight:value,cheekLeft:value,cheekRight:value,blinkLeft:0,blinkRight:0}});
const report=(expressions,durationMs,limbs)=>clinicalReview({},
  {expressions,durationMs,intervals:[],observableMs:0},limbs);
function outage(before,gap,after) {
  const length=before+gap+after;
  const raw=estimateSmiles(Array.from({length:length/40},(_,i)=>
    face(i*40,i*40>=before && i*40<before+gap?null:.8)),length);
  const samples=Array.from({length:length/200},(_,i)=>sample(i*200));
  return {raw,samples,review:()=>expressionReview(raw,{mode:"camera",samples})};
}

test("long cheek interruption preserves both raises and one independently supported mouth pull",()=>{
  const {raw,review}=outage(800,1200,800);
  const copy=structuredClone(raw), x=review();
  assert.deepEqual(x.au6,[span(0,800),span(2000,2800)]);
  assert.equal(x.au12.length,1);
  assert.equal(x.au12[0].unobservedMs,1200);
  assert.deepEqual(x.mouthSamples,raw.au12);
  assert.equal(overallSmiles(x).durationMs,1600);
  assert.deepEqual(x.synchrony,raw.synchrony);
  assert.deepEqual(copy,raw);
  assert.deepEqual(x,review());
});

test("multiple isolated model losses prevent cheek grouping even within long measured flanks",()=>{
  const {review,samples}=outage(1200,1200,1400);
  assert.equal(review().au6.length,1);
  samples[7]={time:1400};
  assert.equal(review().au6.length,1);
  samples[9]={time:1800};
  const result=review();
  assert.equal(result.au6.length,2);
  assert.equal(result.au12.length,1);
  samples[8].subjectMismatch=true;
  assert.equal(review().au12.length,2);
});

test("weak cheek evidence expires on return to baseline without shortening the mouth",()=>{
  const rows=Array.from({length:40},(_,i)=>face(40*i,i<20?.8:0));
  const samples=Array.from({length:8},(_,i)=>sample(i*200));
  for(const s of samples.slice(4)) s.actions.au6=.4;
  const review=()=>expressionReview(estimateSmiles(rows,1600),{mode:"camera",samples});
  const x=review();
  assert.deepEqual(x.au6,[span(0,800)]);
  assert.equal(x.au12[0].endMs,1400);
  assert.equal(x.frames[22].smile,false);
  for(const r of rows.slice(20,22)) r.expression.cheekLeft=r.expression.cheekRight=.08;
  assert.equal(review().au6[0].endMs,1000);
  rows[21].expression=null;
  assert.equal(review().au6[0].endMs,800);
  rows[21]=face(840,.08);
  samples[4].infant=[.7,.7,.9,.9];
  assert.equal(review().au6[0].endMs,800);
});

function blink() {
  // Six frames at 33 ms just miss the 200 ms dwell before a brief blink.
  const rows=Array.from({length:90},(_,i)=>{
    const o=face(33*i,0), lower=i>=12 && i<44?.12:.20;
    o.left=o.right={status:"geometry",width_px:20};
    o.fitted={lids:{left:{lower,upper:-.2},right:{lower,upper:-.2}}};
    if(i>=18 && i<24) o.expression.blinkLeft=o.expression.blinkRight=.7;
    return o;
  });
  const raw=estimateSmiles(rows,2970), samples=[sample(660),sample(858)];
  return {raw,samples,review:()=>expressionReview(raw,{mode:"camera",samples})};
}

test("a confirmed post-blink rise can have an earlier onset without scoring the unconfirmed time",()=>{
  const {raw,review}=blink(), frozen=structuredClone(raw);
  const x=review();
  assert.equal(raw.au6[0].startMs,792);
  assert.equal(x.au6[0].startMs,396);
  assert.equal(x.au6[0].observedStartMs,792);
  assert.equal(x.au6[0].unobservedMs,396);
  assert.deepEqual(x.cheekSamples,raw.au6);
  assert.equal(x.frames[20].au6,false);
  assert.equal(x.frames[20].smile,null);
  assert.deepEqual(x.synchrony,raw.synchrony);
  assert.deepEqual(raw,frozen);
  const r=report(x,2970), scores=scoreReview(r,{au6:[[.4,.78]]});
  assert.equal(scores.au6.matches.tp,0);
  assert.equal(scores.au6.sharedMs,0);
  assert.equal(scores.au6.predictedMs,raw.au6[0].endMs-792);
  const [columns,events]=eventCsv(r,scores,"camera");
  assert.equal(events.find(row=>row[0]==="au6")[columns.indexOf("observed_start_ms")],792);
});

test("no cheek onset recovery on a tracking gap, brief prelude, new subject or weak support",()=>{
  for(const change of [
    ({raw})=>raw.frames[22].blink=null,
    ({raw})=>raw.frames[14].lift=0,
    ({raw})=>raw.frames[17].end--,
    ({samples})=>samples[1].subjectMismatch=true,
    ({samples})=>samples[0].actions.au6=.3,
    ({samples})=>samples[0].infant=[.7,.7,.9,.9],
    ({samples})=>samples.splice(1,1)
  ]) {
    const fixture=blink();
    change(fixture);
    assert.deepEqual(fixture.review().au6,fixture.raw.au6,String(change));
  }
});

function motion(fn) {
  const gaze=Array.from({length:40},(_,i)=>[i*40]);
  const joints=Object.fromEntries(gaze.map(([t],i)=>[t,[fn(i),null]]));
  const track={gaze,scene:{camera:{width:1000,height:1000}}};
  const arms={joints,durationMs:1600,trackedMs:1200,gesture:[],reach:[]};
  return {track,arms,review:()=>movementReview(track,arms)};
}
const chain=(r,y=0)=>[[.2,.3],[.2+r/2,.3+y],[.2+r,.3]];
function lostPeak() {
  const fixture=motion(i=>i<8?chain(.15+.01*i,.08-.004*i):i<13?null:
    chain(.23,i===15?.005:.018));
  fixture.arms.reach=[{...span(0,320),peakMs:280,side:"left",unobservedMs:0}];
  return fixture;
}

test("a clipped reach peak moves to the stronger measured extension without filling the gap",()=>{
  const {review,arms,track}=lostPeak(), original=structuredClone(arms);
  const limbs=review(),e=limbs.reach[0];
  assert.equal(limbs.reach.length,1);
  assert.equal(e.peakMs,600);
  assert.equal(e.endMs,720);
  assert.equal(e.unobservedMs,200);
  assert.deepEqual(arms,original);
  assert.deepEqual(movementReview(track,limbs).reach,limbs.reach);
  const view={spans:[],limbs};
  assert.equal(reviewLabels(view,319)[2].kind,"reach");
  assert.equal(reviewLabels(view,320)[2].kind,"neutral");
  assert.equal(reviewLabels(view,519)[2].kind,"neutral");
  assert.equal(reviewLabels(view,520)[2].kind,"reach");
  const r=report(estimateSmiles([],1600),1600,limbs);
  const scores=scoreReview(r,{reach:[[.34,.48]]});
  assert.equal(scores.reach.matches.tp,0);
  assert.equal(scores.reach.sharedMs,0);
  assert.equal(scoreReview(r,{reach:[[.6,null]]}).reach.pointMatches.tp,1);
  const [cols,events]=eventCsv(r,scores,"camera");
  const row=events.find(r=>r[0]==="reach");
  assert.equal(row[cols.indexOf("gap_start_ms")],320);
  assert.equal(row[cols.indexOf("gap_end_ms")],520);
});

test("no replacement peak across a long loss, conflicting pose, other reach or a lone frame",()=>{
  for(const change of [
    a=>{for(let t=520;t<=600;t+=40) a.joints[t][0]=null;},
    a=>a.joints[520][0]=chain(.35),
    a=>a.joints[520][0]=chain(.22,.055),
    a=>a.joints[560][0]=null,
    a=>a.reach.push({...span(560,920),side:"right",peakMs:800}),
    a=>a.reach[0].towardCaregiver=true,
    a=>a.reach[0].peakMs=200,
  ]) {
    const {arms,review}=lostPeak();
    change(arms);
    assert.deepEqual(review().reach,arms.reach,String(change));
  }
});

test("gesture onset follows ongoing relative motion and respects tracking gaps and preceding reaches",()=>{
  const {arms,review}=motion(i=>chain(.1+i*.005));
  arms.gesture=[{side:"left",...span(800,1120)}];
  assert.ok(review().gesture[0].startMs<500);
  arms.joints[400][0]=null;
  assert.equal(review().gesture[0].startMs,440);
  arms.reach=[{side:"left",...span(520,720),peakMs:600}];
  assert.equal(review().gesture[0].startMs,720);
  const still=motion(()=>chain(.18));
  still.arms.gesture=arms.gesture;
  assert.equal(still.review().gesture[0].startMs,800);
});
