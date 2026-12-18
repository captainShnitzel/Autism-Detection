import test from "node:test";
import assert from "node:assert/strict";
import {lookEvents} from "../web/engagement.mjs";
import {competingTargets} from "../web/scene-review.mjs";
import {challengeCamera} from "../web/gaze.mjs";
import {scoreReview} from "../web/clinical.mjs";

test("one look across a confirmed blink, excluding the blink from time agreement",()=>{
  const intervals=[{startMs:0,endMs:800,endReason:"unobservable",episode:1},
    {startMs:840,endMs:1600,episode:1,endReason:"cutoff"}];
  const gap={kind:"uncertain",startMs:800,endMs:840,displayContext:"toward"};
  const f={time:800,end:840,reason:"blink",obs:{passes:"both",head:{source:"face_mesh"}}};
  const events=lookEvents(intervals,[gap],[f]);
  assert.equal(events.length,1);
  assert.equal(events[0].unobservedMs,40);
  assert.equal(intervals[0].endMs,800);
  const score=scoreReview({durationMs:1600,events:{gaze:events},coverage:{gaze:1560},
    gazeSamples:intervals},{gaze:[[0,1.6]]}).gaze;
  assert.equal(score.matches.tp,1);
  assert.equal(score.sharedMs,1560);
  assert.equal(score.iou,.975);
  for(const e of [{...f,reason:"conflict"},{...f,end:830},{...f,inferred:true},{...f,obs:null}])
    assert.equal(lookEvents(intervals,[gap],[e]).length,2);
  assert.equal(lookEvents(intervals,[gap],[]).length,2);
  assert.equal(lookEvents([intervals[0],{...intervals[1],episode:2}],[gap],[f]).length,2);
});
test("a weak competing target needs a strong start and independent or adjacent confirmation",()=>{
  const row=(time,inFrame=.9,yaw=0)=>({time,infant:[.1,.1,.2,.2],
    target:{x:.8,y:.8,peak:.6,inFrame},mobile:{pitch:0,yaw}});
  function cuts(...samples) {
    const durationMs=1400;
    return competingTargets({stepMs:200,mode:"camera",durationMs,frames:samples.length,samples},
      {gaze:samples.map(s=>[s.time])},durationMs);
  }
  const start=[row(0),row(200)];
  const stop=endMs=>[{startMs:0,endMs}];
  assert.deepEqual(cuts(row(0,.7,40),row(200,.7,40)),[]);
  assert.deepEqual(cuts(row(0),row(200,.7,40)),[]);
  assert.deepEqual(cuts(...start,row(400,.7),row(600)),stop(850));
  assert.deepEqual(cuts(...start,row(400,.7,40),row(600,.7,40)),stop(600));
  assert.deepEqual(cuts(...start,row(400,.7),row(800)),stop(400));
  assert.deepEqual(cuts(...start,row(400,.59,40)),stop(400));
  assert.deepEqual(cuts(...start,row(700,.7,40)),stop(450));
  assert.deepEqual(cuts(...start,{...row(400,.7,40),infant:null}),stop(400));
  assert.deepEqual(cuts(...start,{...row(400,.7,40),target:null}),stop(400));
});

test("scene assistance requires aligned repeated evidence and leaves missing gaze unknown",()=>{
  const track={gaze:[[0],[200],[400],[600]]};
  const s={infant:[.1,.1,.2,.2],target:{x:.8,y:.8,inFrame:.95,peak:.8}};
  const pass={mode:"camera",frames:4,durationMs:800,stepMs:200,samples:[{time:0},{...s,time:200},{...s,time:400},{time:600}]};
  const cuts=competingTargets(pass,track,800);
  assert.deepEqual(cuts,[{startMs:200,endMs:600}]);
  assert.deepEqual(competingTargets({...pass,samples:[pass.samples[1]]},track,800),[]);
  for(const p of [{mode:"visible"},{durationMs:700},{samples:[{...s,time:310}]}])
    assert.equal(competingTargets({...pass,...p},track,800),null);
  const a=challengeCamera([{kind:"toward",startMs:0,endMs:300},
    {kind:"uncertain",startMs:300,endMs:500},{kind:"toward",startMs:500,endMs:800}],cuts);
  assert.deepEqual(a.map(x=>[x.kind,x.endMs]),[["toward",200],["away",300],["uncertain",500],["away",600],["toward",800]]);
});
