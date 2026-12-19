import assert from "node:assert/strict";
import {test} from "node:test";
import {frameCsv} from "../web/diagnostics.mjs";
import {parseFrameLabels} from "../web/framescore.mjs";
import {comparisonInput,reviewGaze,defaults,reviewColumns,version} from "../web/review.mjs";
import {reliability,smoothAngles,stabilize,markDisplayGaps} from "../web/stabilize.mjs";
import {residuals} from "../tools/stability.mjs";
import {benchmark} from "../tools/compare.mjs";

function track(points, dt=33) {
  const gaze=[],observations=[];
  for (const [i,p] of points.entries()) {
    const time=i*dt;
    const eye={status:"ok",width_px:24,opening:.35,vertical:0,horizontal:0,iris_y:0};
    const head={source:"face_mesh",yaw_deg:0,pitch_deg:0};
    gaze.push(p ? [time,...p] : [time]);
    observations.push({timestamp_ms:time,passes:p ? "both" : "missing",head,
      eyes:p ? {eyes_used:2} : null,left:{...eye},right:{...eye},
      reverse_yaw:0, forward_direction:p, backward_direction:p,
      fitted:{head:[0,0],gaze:p,error:.01,lids:{left:{visible:.9},right:{visible:.9}}}});
  }
  return {gaze,observations};
}

const repeat=(n,p)=>Array.from({length:n},()=>p);
test("the sampled control never borrows camera or action assistance",()=>{
  const t=track(repeat(40,[0,0])), duration=1320;
  const sceneRun={mode:"camera",frames:40,durationMs:duration,stepMs:200,
    samples:[198,396,594].map(time=>({time,infant:[.1,.1,.2,.2],
      target:{x:.85,y:.85,peak:.7,inFrame:.9}}))};
  const settings={sceneRun};
  const assisted=reviewGaze(t,duration,"camera",settings);
  const original=reviewGaze(t,duration);
  assert.equal(assisted.sceneAssisted,true);
  assert.notDeepEqual(assisted.intervals,original.intervals);
  assisted.rawExpressions={frames:[]};
  assisted.expressions={frames:[{time:198,au6:true}]};
  const input=comparisonInput(assisted,t,"camera",settings);
  assert.deepEqual(input.intervals,original.intervals);
  assert.deepEqual(input.spans,original.spans);
  assert.deepEqual(input.frames,original.frames);
  assert.equal(input.expressions,assisted.rawExpressions);
  assert.equal(comparisonInput(original,t,"camera",{}).frames,original.frames);
});

test("expression assistance remains independent of gaze calibration and subject identity is checked",()=>{
  const t=track(repeat(40,[0,0])), ms=1320;
  const camera={mode:"camera",backend:"pyafar",frames:40,durationMs:ms,stepMs:200,
    samples:[0,198,396,594].map(time=>({time,infant:[.1,.1,.4,.4],actions:{au12:.9,au6:.8}}))};
  const partial=reviewGaze(t,ms,"camera",{sceneRun:{...camera,expressionsOnly:true}});
  assert.equal(partial.sceneAssisted,false);
  assert.equal(partial.expressionRun.expressionsOnly,true);
  const calibrated=reviewGaze(t,ms,"camera",{sceneRun:camera,cameraIntervals:[[0,330]]});
  assert.equal(calibrated.sceneAssisted,false);
  assert.equal(calibrated.expressionRun,camera);
  const sceneRun={...camera,mode:"visible"};
  assert.equal(reviewGaze(t,ms,"camera",{sceneRun}).expressionRun,null);
  t.indices=[1];
  t.samples=t.gaze.map(([time])=>[time,time===198?.82:.25,.25]);
  const checked=reviewGaze(t,ms,"camera",{sceneRun});
  assert.equal(checked.sceneAssisted,false);
  assert.equal(checked.expressionRun.subjectChecked,true);
  assert.equal(checked.expressionRun.samples[1].actions,null);
  assert.equal(checked.expressionRun.samples[0].actions.au6,.8);
  assert.equal(sceneRun.samples[1].actions.au6,.8);
  assert.equal(reviewGaze(t,ms,"camera",{sceneRun,assist:false}).expressionRun,null);
  assert.equal(reviewGaze(t,ms,"camera",{sceneRun:{...camera,frames:42}}).expressionRun,null);
});

const seq=(angles)=>angles.map((angle,i)=>angle==null ? null :
  {time:33*i,point:[angle,0],group:"face",weight:.9});

test("remove isolated noise, retain step edges, segment boundaries and missing time",()=>{
  const rows=seq([0,1,22,1,0,null,30,30,0,0,0]);
  const sm=smoothAngles(rows);
  assert.ok(Math.abs(sm[2][0])<2);
  assert.equal(sm[5],null);
  assert.equal(sm[6][0],30);
  assert.ok(sm[7][0]>29 && sm[8][0]<1);
  const edge=seq([0,20,0]);
  edge[2].group="other";
  assert.equal(smoothAngles(edge)[1][0],20);
  edge[2].group="face";
  edge[2].time=200;
  assert.equal(smoothAngles(edge)[1][0],20);
});

test("head tracking can survive lost eyes, conflicts cannot supply a weight",()=>{
  const t=track([[0,0],null,[0,0]]);
  const o=t.observations[1];
  o.head.yaw_deg=20;
  assert.equal(reliability(o).eyes,0);
  assert.ok(reliability(o).head>0);
  const s=stabilize(t.gaze,t.observations,100);
  assert.deepEqual(s.samples[1],[33]);
  assert.equal(s.observations[1].head.yaw_deg,0);
  assert.equal(o.head.yaw_deg,20);
  assert.deepEqual(reliability({...o,passes:"head_conflict"}),{head:0,eyes:0});
  const valid=t.observations[0];
  assert.ok(reliability(valid).eyes>reliability({...valid,eyes:{eyes_used:1}}).eyes);
});

test("vertical motion uses one measured vector and never invents an arrow or an event for missing eyes",()=>{
  for (const pitch of [-38,38]) {
    const t=track([...repeat(36,[0,0]),...repeat(12,[0,pitch]),...repeat(10,null)]);
    const original=structuredClone(t);
    const result=reviewGaze(t,58*33,"camera",{socketDown:true,partialDown:true,reviewLids:true});
    assert.equal(result.events.length,1);
    assert.equal(result.events[0].startMs,36*33);
    assert.equal(result.frames[40].kind,"away");
    assert.equal(Math.sign(result.frames[40].motion.gazeVector[1]),Math.sign(pitch));
    assert.ok(!result.baseline && !result.socket && !result.lids && !result.pitchTieActive);
    assert.ok(result.frames.every(f=>!f.motion.simulatedVector));
    assert.equal(result.frames.at(-1).motion.gazeVector,null);
    assert.equal(result.frames.at(-1).kind,"uncertain");
    assert.deepEqual(t,original);
  }
});

test("firm evidence can confirm retrospectively, but one sample cannot switch state",()=>{
  const run=n=>reviewGaze(track([...repeat(15,[0,0]),...repeat(n,[40,0])]),(15+n)*33);
  assert.equal(run(1).events.length,0);
  assert.equal(run(3).events.length,0);
  assert.equal(run(4).events[0].startMs,495);
  assert.equal(reviewGaze(track([...repeat(15,[0,0]),...repeat(4,[40,0])]),627,
    "camera",{stabilize:false}).events.length,0);
});

test("brief display gaps are still unobservable, with no hold across conflicts or real departures",()=>{
  const t=track([...repeat(12,[0,0]),null,...repeat(10,[0,0]),null,...repeat(12,[42,0])]);
  const result=reviewGaze(t,36*33);
  const gaps=result.spans.filter(s=>s.kind==="uncertain");
  assert.equal(gaps.length,2);
  assert.deepEqual(gaps.map(s=>s.displayContext),["toward",undefined]);
  assert.equal(result.observableMs,34*33);
  assert.equal(result.events.length,1);
  assert.equal(result.events[0].gapMs,33);
  const spans=[{kind:"away"},{kind:"uncertain",startMs:5,endMs:40},{kind:"away"}];
  markDisplayGaps(spans,[{time:5,obs:{passes:"conflict"},raw:"uncertain"}],150);
  assert.equal(spans[1].displayContext,undefined);
});

test("opening defaults, offline comparison and frame export are consistent",()=>{
  const t=track([...repeat(12,[0,0]),...repeat(12,[40,0])]);
  const r=reviewGaze(t,792);
  const b=benchmark(t,{durationMs:792,departures:[396],toleranceMs:50,history:false});
  assert.deepEqual(Object.keys(b.variants),["opening","unstabilized"]);
  assert.deepEqual(b.variants.opening.options,defaults);
  assert.equal(b.variants.opening.disengagements.tp,1);
  assert.equal(b.variants.opening.observableMs,r.observableMs);
  assert.equal(r.estimator,defaults.estimator);
  assert.ok(r.stabilized);
  const [keys,rows]=reviewColumns(...frameCsv(t,r,"camera"));
  assert.ok(rows.every(row=>row.length===keys.length));
  assert.ok(!keys.some(k=>k.includes("down")));
  assert.equal(rows[0][keys.indexOf("review_version")],version);
  assert.ok(rows[0][keys.indexOf("eye_reliability")]>.8);
  assert.deepEqual(parseFrameLabels("time_ms,label\n200,down",792,true),[{timeMs:200,label:"away"}]);
});

test("stability metric uses actual frame times and rejects mismatched or inferred observations",()=>{
  const row=(time,x)=>({time,motion:{gazeVector:[x,0,0]}});
  const a=[row(0,0),row(10,2),row(40,4)],b=[row(0,0),row(10,1),row(40,4)];
  assert.deepEqual(residuals(a,b,"gazeVector"),{n:1,before:1,after:0});
  a[1].inferred=true;
  assert.equal(residuals(a,b,"gazeVector").n,0);
  a[1].time++;
  assert.throws(()=>residuals(a,b,"gazeVector"),/timestamps/);
});
