import test from "node:test";
import assert from "node:assert/strict";
import {expressionReview,estimateSmiles} from "../web/smiles.mjs";
import {clinicalReview,scoreReview,eventCsv} from "../web/clinical.mjs";

function fixture() {
  const observations=Array.from({length:60},(_,i)=>({
    timestamp_ms:40*i,head:{source:"face_mesh",yaw_deg:0,pitch_deg:0},
    expression:i>=20 && i<40 ? null : {smileLeft:.8,smileRight:.8,
      cheekLeft:.5,cheekRight:.5,blinkLeft:0,blinkRight:0}
  }));
  const samples=Array.from({length:12},(_,i)=>({time:200*i,infant:[.1,.2,.3,.4],
    actions:{au6:.8,au12:.8}}));
  const raw=estimateSmiles(observations,2400);
  const pass={mode:"camera",samples};
  return {raw,pass,samples,review:()=>expressionReview(raw,pass)};
}

test("cheek fragments can share a count without filling the gap or joining smile events",()=>{
  const {raw,samples,review}=fixture();
  samples[5]={time:1000};
  const x=review();
  assert.equal(raw.au6.length,2);
  assert.equal(x.au6.length,1);
  assert.equal(x.au6[0].unobservedMs,800);
  assert.deepEqual(x.cheekSamples,raw.au6);
  assert.equal(x.cheekMs,1600);
  assert.equal(x.jointMs,raw.jointMs);
  assert.equal(x.frames[25].smile,null);
  assert.equal(x.frames[25].au6,false);
  assert.deepEqual(x.smile,raw.smile);
  assert.equal(x.smile.length,2);
  const result=clinicalReview({}, {expressions:x,durationMs:2400,intervals:[],observableMs:0});
  assert.equal(result.summary.au6.count,1);
  const scores=scoreReview(result,{au6:[[0,2.4]]});
  assert.equal(scores.au6.predictedMs,1600);
  assert.equal(scores.au6.sharedMs,1600);
  assert.equal(scores.au6.matches.tp,1);
  assert.equal(scoreReview(result,{au6:[[.9,1.5]]}).au6.sharedMs,0);
  const [columns,rows]=eventCsv(result,scores,"camera");
  const row=rows.find(r=>r[0]==="au6" && r[1]==="estimate");
  assert.equal(row[columns.indexOf("unobserved_within_window_ms")],800);
});

test("abstain on a release, lost support, a second face or insufficient anchors",()=>{
  for(const change of [
    ({raw})=>raw.frames[21].cheek=0,
    ({samples})=>samples[5].actions.au6=.2,
    ({samples})=>samples[5].infant=[.6,.6,.8,.8],
    ({samples})=>samples[5].actions=null,
    ({samples})=>samples[3].actions.au6=.55,
    ({samples})=>{samples[5]={time:1000};samples[6]={time:1200};},
    ({pass})=>pass.mode="visible",
  ]) {
    const fixtureData=fixture();
    change(fixtureData);
    assert.equal(fixtureData.review().au6.length,2,String(change));
  }
});

test("a shared dropout changes counts only, including coactivation and CSV",()=>{
  const {raw,review}=fixture(), original=structuredClone(raw);
  const x=review();
  assert.equal(x.au12.length,1);
  assert.equal(x.au12[0].unobservedMs,800);
  assert.deepEqual(x.mouthSamples,raw.au12);
  assert.deepEqual(x.smile,raw.smile);
  assert.deepEqual(x.synchrony,raw.synchrony);
  assert.equal(x.frames[25].smile,null);
  assert.equal(x.frames[25].au12,false);
  assert.equal(x.mouthMs,raw.mouthMs);
  assert.deepEqual(raw,original);
  assert.deepEqual(review(),x);
  const result=clinicalReview({}, {expressions:x,durationMs:2400,intervals:[],observableMs:0});
  assert.equal(result.summary.counts.au12,1);
  assert.equal(result.summary.coactivation.withAU6,1);
  assert.equal(result.summary.coactivation.events.length,1);
  const scores=scoreReview(result,{au12:[[0,2.4]]});
  assert.equal(scores.au12.matches.tp,1);
  assert.equal(scores.au12.predictedMs,1600);
  assert.equal(scores.au12.sharedMs,1600);
  const gap=scoreReview(result,{au12:[[.9,1.5]]}).au12;
  assert.equal(gap.sharedMs,0);
  assert.equal(gap.matches.tp,0);
  const [cols,rows]=eventCsv(result,scores,"camera");
  const row=rows.find(r=>r[0]==="au12" && r[1]==="estimate");
  assert.equal(row[cols.indexOf("unobserved_within_window_ms")],800);
  assert.equal(row[cols.indexOf("au12_with_au6")],true);
});

test("mouth grouping requires cheek continuity, strong anchors and no sustained release",()=>{
  for(const change of [
    ({samples})=>samples[5].actions.au6=.1,
    ({samples})=>samples[5].actions.au12=.05,
    ({samples})=>samples[4].actions.au12=null,
    ({samples})=>samples[6].subjectMismatch=true,
    ({samples})=>samples[2].actions.au12=.4,
    ({samples})=>samples[6].infant=[.6,.6,.8,.8],
    ({samples})=>samples.slice(4,8).forEach(s=>s.actions.au12=.3),
    ({raw})=>raw.frames.slice(20,24).forEach(f=>f.mouthIntensity=0),
    ({raw})=>raw.au12[0].endMs=720,
    ({pass})=>pass.mode="visible",
  ]) {
    const x=fixture();
    change(x);
    assert.equal(x.review().au12.length,2,String(change));
  }
});

test("short measured edges are excluded from the missing duration",()=>{
  const {raw,review}=fixture();
  raw.frames[20].mouthIntensity=0;
  raw.frames[39].mouthIntensity=.3;
  const x=review();
  assert.equal(x.au12[0].unobservedMs,720);
  assert.deepEqual(x.mouthSamples,raw.au12);
});
