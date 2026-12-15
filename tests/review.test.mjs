import {test} from "node:test";
import assert from "node:assert/strict";
import {detectGaze} from "../web/gaze.mjs";
import {frameCsv, comparisonCsv} from "../web/diagnostics.mjs";
import {summarize} from "../web/metrics.mjs";
import {benchmark} from "../tools/compare.mjs";

const review={estimator:"geometry", socketDown:true, partialDown:true, supportedGapsOnly:true};
const run=(t, options=review, recover=true, fusion=true)=>detectGaze(t.gaze,t.gaze.at(-1)[0]+50,
  "camera", t.observations,true,recover,true,fusion,true, options);

function sequence() {
  const gaze=[], observations=[];
  for (let i=0;i<60;i++) {
    const time=i*50, down=i>=40, partial=i>=48;
    const eye=()=>({width_px:22, status:"ok", opening:down ? .13 : .36, iris_y:down ? .02 : -.05,
      horizontal:0, vertical:0, center_error:.01, lid_error:.01});
    const lid=()=>({visible:down ? .4 : .8,iris:[0,down ? -.05 : 0]});
    const pixel=()=>({x:0,y:down ? .06 : 0,quality:.65});
    const o={timestamp_ms:time, passes:"both", head:{source:"face_mesh", yaw_deg:0,pitch_deg:0,roll_deg:0},
      eyes:{eyes_used:partial?1:2},right:eye(),left:eye(),pixels:{left:pixel(),right:pixel()},
      fitted:{head:[3,0], gaze:[13,0], error:.02, sigma:1, lids:{left:lid(),right:lid()}}};
    if (partial) {
      o.left.opening=.07;
      o.left.status="narrow";
      o.fitted.lids.left.visible=.16;
    }
    gaze.push([time,down && !partial ? 22 : 0,0]);
    observations.push(o);
  }
  return {gaze,observations};
}

test("geometry keeps the head, lids and fitted rays for inspection without changing original angles",()=>{
  const t=sequence(), copy=structuredClone(t);
  const r=run(t, review,true,false);
  assert.equal(r.meshPairs,0);
  assert.equal(r.fittedHeads,60);
  assert.equal(r.frames[5].offset,0);
  assert.equal(r.frames[5].obs.head.yaw_deg,3);
  assert.equal(r.frames[5].obs.mesh.gaze[0],13);
  assert.ok(run(t,{},true,false).frames[5].offset>0);
  assert.deepEqual(t,copy);
});

test("partial evidence extends only the existing departure and never supplies a tracked gaze vector",()=>{
  const t=sequence(), r=run(t), plain=run(t,{...review,partialDown:false});
  assert.equal(plain.frames.at(-1).kind,"uncertain");
  assert.equal(r.socket.extended,12);
  assert.deepEqual(r.events.map(e=>e.startMs),[2000]);
  assert.deepEqual(plain.events.map(e=>e.startMs),[2000]);
  for (const f of r.frames.slice(48)) {
    assert.equal(f.reason,"partial_down");
    assert.equal(f.partialReason,"narrow_eyes");
    assert.equal(f.kind,"away");
    assert.equal(f.motion.gazeVector,null);
    assert.equal(f.motion.simulatedVector[1],-1);
  }
  const [headers,rows]=frameCsv(t,r,"camera");
  assert.ok(rows.every(row=>row.length===headers.length));
  for (const [name,value] of Object.entries({prior_partial_evidence:"narrow_eyes",
      partial_down_active:true,gap_policy:"supported",eye_estimator:"geometry"})) {
    assert.equal(rows.at(-1)[headers.indexOf(name)],value);
  }
});

test("continuation requires measured bilateral descent, visibility, pixels and uninterrupted support",()=>{
  for (const mutate of [
    o=>o.left.iris_y=null, o=>o.left.iris_y=-.05, o=>o.fitted.lids.left.iris=null,
    o=>o.fitted.lids.right.visible=.18, o=>o.pixels.right=null,
    o=>o.pixels.right.quality=.05, o=>o.pixels.right.y=0, o=>o.eyes=null,
    o=>o.passes="forward", o=>o.reason="subject_rejected", o=>o.passes="head_conflict",
    o=>o.fitted.lids.left.visible=0, o=>o.left.opening=0,
  ]) {
    const t=sequence();
    t.observations.slice(48).forEach(mutate);
    assert.equal(run(t).socket.extended,0, String(mutate));
  }
  const t=sequence();
  assert.equal(run(t,review,true,false).socket.extended,undefined);
  assert.equal(run(t,{...review,socketDown:false}).socket,null);
  for (const o of t.observations.slice(40,48)) o.left.iris_y=-.05;
  assert.equal(run(t).socket.extended,0);
});

test("dropout, long timestamp steps and a blink stop continuation",()=>{
  for (const change of [
    t=>t.observations[51].fitted.lids.left.iris=null,
    t=>t.observations[51].passes="conflict",
    t=>{t.observations[51].left.opening=t.observations[51].right.opening=.04;},
    t=>{for (let i=51;i<t.gaze.length;i++) {
      t.gaze[i][0]+=120;t.observations[i].timestamp_ms+=120;
    }},
  ]) {
    const t=sequence();
    change(t);
    assert.equal(run(t).socket.extended,0,String(change));
  }
});

function withGap(duration) {
  const samples=sequence();
  samples.gaze.length=samples.observations.length=36;
  samples.gaze.forEach((row,i)=>{
    const o=samples.observations[i];
    if (row[0]>=600+duration) row[1]=50;
    else if (row[0]>=600) {row.length=1; o.eyes=null; o.left=o.right=null;}
  });
  return samples;
}

test("review excludes unsupported long gaps from totals, preserves their endpoints and leaves spans intact",()=>{
  for (const [gap,n] of [[100,1],[300,1],[700,0]]) {
    const t=withGap(gap), r=run(t), permissive=run(t,{}), strict=run(t,review,false);
    assert.equal(r.gapPolicy,"supported");
    assert.equal(r.events.length,n);
    assert.equal(summarize(r.intervals,0,r.durationMs).interruptions,n);
    assert.equal(permissive.events.length,1);
    assert.equal(strict.events.length,Number(gap<=150));
    assert.equal(strict.gapPolicy,"none");
    assert.deepEqual(permissive.spans,r.spans);
    assert.equal(r.observableMs,1800-gap);
    if (gap===700) {
      assert.deepEqual(r.candidates,[{startMs:600,endMs:1300}]);
      assert.equal(r.intervals[0].endReason,"unobservable");
    }
    if (gap===300) assert.equal(r.events[0].gapEvidence,"supported");
  }
});

test("CLI reports withheld gaps, paired calibration and stable uncalibrated scores",()=>{
  const t=withGap(700), v=benchmark(t,{durationMs:1800,departures:[1300],toleranceMs:100,
    cameraIntervals:[[100,350]]}).variants;
  assert.equal(v.review.endpointOnlyGaps,1);
  assert.equal(v.control.disengagements.tp,1);
  assert.equal(v.review.disengagements.fn,1);
  assert.equal(v.reviewCalibrated.gapPolicy,"supported");
  assert.equal(v.controlCalibrated.gapPolicy,"all");
  assert.deepEqual(v.reviewCalibrated.options.cameraIntervals,[[100,350]]);
  const [labels,rows]=comparisonCsv([v.review.disengagements],"camera",true,true,true,true,true,true,true,run(t));
  assert.equal(rows[0][labels.indexOf("gap_policy")],"supported");
});
