import test from "node:test";
import assert from "node:assert/strict";
import {majority, mobileVote, modelReview, sceneEvidence, voteReview, voterReview} from "../web/scene-review.mjs";
import {coordinates,sampleAt} from "../web/scene-panel.mjs";
import {scoreReview} from "../web/clinical.mjs";

const span=(startMs,endMs)=>({startMs,endMs});
const infant=[.7,.4,.9,.6], caregiver=[.1,.4,.3,.6];
const target={x:.2,y:.5,inFrame:.94,peak:.45};
const mobile={yaw:50,pitch:0};
const on={au6:.9,au12:.8};
const sample=(time,extra={})=>({time,infant,caregiver,target,mobile,aspect:2,...extra});
function run(samples,mode="visible") {
  return {samples,mode,stepMs:200};
}
function current(times,kind="toward") {
  return {
    durationMs:1200,intervals:[span(0,1200)],spans:[],
    frames:times.map(time=>({time,kind,motion:{gazeVector:[-1,0,0]}})),
    expressions:{method:"cheekSquint",frames:times.map(time=>({time,end:time+100,
      mouth:.5,cheek:.6,au12:true,au6:true,smile:true}))},
  };
}
const track={indices:[1],samples:[[0,.8,.5]]};

test("all 27 vote combinations count only explicit decisions",()=>{
  const states=[true,false,null];
  for (const a of states) for (const b of states) for (const c of states) {
    const expected=a===b || a===c ? a : b===c ? b : null;
    assert.equal(majority(a,b,c),expected);
  }
  assert.equal(majority(false,undefined,null),null);
  assert.equal(majority(1,1,true),null);
});

test("offscreen and unresolved gaze cannot count as toward-camera evidence",()=>{
  assert.equal(sceneEvidence(sample(0),"camera"),"away");
  for (const t of [undefined,{...target,inFrame:.1},{...target,peak:0},{...target,x:.8}])
    assert.equal(sceneEvidence(sample(0,{target:t}),"camera"),null);
  assert.equal(sceneEvidence(sample(0),"visible"),"toward");
  assert.equal(sceneEvidence(sample(0,{target:{...target,x:.38}}),"visible"),null);
  assert.equal(sceneEvidence(sample(0,{target:{...target,x:.7}}),"visible"),"away");
});

test("visible caregiver direction is distinct from a look at the lens",()=>{
  assert.equal(mobileVote(sample(0),"visible"),true);
  assert.equal(mobileVote(sample(0),"camera"),false);
  assert.equal(mobileVote(sample(0,{mobile:{yaw:-50,pitch:0}}),"visible"),false);
  assert.equal(mobileVote(sample(0,{mobile:{yaw:0,pitch:0}}),"visible"),null);
  assert.equal(mobileVote(sample(0,{mobile:{yaw:0,pitch:0}}),"camera"),true);
  assert.equal(mobileVote(sample(0,{mobile:{yaw:23,pitch:0}}),"camera"),null);
  const missing=voteReview(run([sample(0,{caregiver:null})]),current([0]),track);
  assert.deepEqual(missing.cells[0].votes.gaze,[null,null,null]);
  assert.equal(missing.coverage.gaze,0);
  assert.equal(scoreReview(missing,{gaze:[[0,.1]]}).gaze.unscored,true);
});

test("one vote per method, with no double counting of camera fusion or action units",()=>{
  const base=current([0]);
  const v=voteReview(run([sample(0,{mobile:null,libre:null,actions:{au12:.8,au6:.1}})],"camera"),base);
  assert.deepEqual(v.cells[0].votes.gaze,[true,false,null]);
  assert.equal(v.cells[0].gaze,null);
  assert.equal(v.cells[0].au12,true);
  assert.equal(v.cells[0].au6,null);
  assert.deepEqual(v.cells[0].votes.smile,[true,false,null]);
  assert.equal(v.cells[0].smile,null);
  const a=voteReview(run([sample(0,{actions:{au6:.1,au12:.8},libre:{au6:.9,au12:.1}})]),base,track);
  assert.equal(a.cells[0].au12,true);
  assert.equal(a.cells[0].au6,true);
  assert.equal(a.cells[0].smile,false);
});

test("visible mode rejects the wrong subject or timestamp and both remaining systems can still win",()=>{
  const pass=run([sample(0,{actions:on,libre:on})]);
  for (const samples of [[[0,.2,.5]],[[100,.8,.5]],[[0]],[]]) {
    const v=voteReview(pass,current([0]),{...track,samples});
    assert.deepEqual(v.cells[0].votes.gaze,[null,true,true]);
    assert.deepEqual(v.cells[0].votes.smile,[null,true,true]);
    assert.equal(v.cells[0].smile,true);
  }
  const v=voteReview(pass,current([0],"away"),track);
  assert.deepEqual(v.cells[0].votes.gaze,[true,true,true]);
  const noInfant=voteReview(run([sample(0,{infant:null,actions:on,libre:on})]),current([0]),track);
  assert.equal(noInfant.coverage.smile,0);
  assert.equal(noInfant.coverage.gaze,0);
});

test("two repeated away samples can interrupt a camera interval without mutating the base",()=>{
  const base=current([0,200,400,600]);
  const before=structuredClone(base);
  const pass=run([sample(0,{target:null}),sample(200),sample(400),sample(600,{target:null})],"camera");
  const review=modelReview(pass,base);
  assert.deepEqual(review.events.gaze,[span(0,200),span(600,1200)]);
  assert.deepEqual(review.away,[span(200,600)]);
  assert.equal(review.coverage.gaze,1200);
  assert.deepEqual(modelReview(run([sample(0)],"camera"),base).events.gaze,base.intervals);
  assert.deepEqual(base,before);
});

test("no held votes across gaps, bogus timestamps or unknown samples",()=>{
  const pass=run([sample(0),sample(800)]);
  const v=voteReview(pass,current([0,800]),track);
  assert.deepEqual(v.events.gaze,[span(0,250),span(800,1050)]);
  assert.equal(v.coverage.gaze,500);
  assert.equal(sampleAt(v.cells,249),v.cells[0]);
  assert.equal(sampleAt(v.cells,250),null);
  assert.deepEqual(modelReview(pass,current([0,800])).events.gaze,[]);
  assert.throws(()=>voteReview(run([sample(0),sample(0)]),current([0]),track),/timestamps/);
  assert.throws(()=>voteReview(run([sample(2)]),current([0]),track),/source frame/);
  assert.equal(coordinates("0 0 0 0"),null);
  assert.deepEqual(coordinates("0, .3, .4, 1"),[0,.3,.4,1]);
});

test("manual scoring at 500 ms is inclusive, leaves detections untouched, and requires overlap",()=>{
  const times=[0,200,400,600,800];
  const v=voteReview(run(times.map(t=>sample(t))),current(times),track);
  const before=structuredClone(v);
  assert.equal(scoreReview(v,{gaze:[[.5,1.0]]}).gaze.matches.tp,1);
  assert.equal(scoreReview(v,{gaze:[[.501,1.0]]}).gaze.matches.tp,0);
  assert.equal(scoreReview(v,{gaze:[[1.05,1.1]]}).gaze.matches.tp,0);
  assert.equal(scoreReview(v,{}).gaze,null);
  assert.deepEqual(v,before);
});

test("matched-rate controls reuse the actual voters' instants and leave the vote intact",()=>{
  const pass=run([sample(0,{actions:on,libre:null}),sample(200,{target:null})],"camera");
  const votes=voteReview(pass,current([0,200]));
  const snapshot=structuredClone(votes);
  assert.deepEqual(voterReview(votes,0).events.gaze,[span(0,450)]);
  assert.deepEqual(voterReview(votes,1).away,[span(0,200)]);
  assert.equal(voterReview(votes,2).coverage.smile,0);
  assert.deepEqual(votes,snapshot);
  assert.throws(()=>voterReview(votes,3),/voter/);
});
