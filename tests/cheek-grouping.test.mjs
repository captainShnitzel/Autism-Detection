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
