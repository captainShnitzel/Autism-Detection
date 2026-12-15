import {test} from "node:test";
import assert from "node:assert/strict";
import {detectGaze} from "../web/gaze.mjs";
import {frameCsv} from "../web/diagnostics.mjs";
import {benchmark} from "../tools/compare.mjs";

// 2 s open, 0.5 s looking away, a restricted return, then 0.8 s open.
// Pose and angular samples deliberately disagree with the downward cue.
function track() {
  const gaze=[], observations=[];
  for (let i=0;i<70;i++) {
    const time=i*50, away=i>=40 && i<50, low=i>=50 && i<54;
    const eye=()=>({width_px:24, status:"ok", opening:low ? .16 : away ? .2 : .36,
      iris_y:away ? .03 : -.03, vertical:low ? -.04 : -.01, horizontal:0,
      center_error:.01,lid_error:.01});
    const lid=()=>({visible:low ? .36 : away ? .45 : .8,iris:[0,away ? -.06 : 0]});
    gaze.push([time,away ? 40 : 0,0]);
    observations.push({timestamp_ms:time,passes:"both",eyes:{eyes_used:2},left:eye(),right:eye(),
      head:{source:"face_mesh",yaw_deg:0,pitch_deg:0,roll_deg:90},
      fitted:{head:[0,0],error:.02,lids:{left:lid(),right:lid()}}});
  }
  return {gaze,observations};
}
const run=(t,reviewLids=true,overrides={})=>detectGaze(t.gaze,3500,"camera",t.observations,
  true,true,true,false,true,{estimator:"geometry",socketDown:true,reviewLids,...overrides});

test("a restricted return becomes uncertain until both eyes reopen, with evidence in the CSV",()=>{
  const t=track(), original=structuredClone(t), a=run(t,false), b=run(t);
  assert.equal(a.intervals.at(-1).startMs,2500);
  assert.equal(b.intervals.at(-1).startMs,2700);
  assert.equal(b.lids.withheld,4);
  assert.equal(a.observableMs-b.observableMs,200);
  assert.deepEqual(b.events.map(e=>e.startMs),[2000]);
  assert.deepEqual(a.events.map(e=>e.startMs),[2000]);
  for (const f of b.frames.slice(50,54)) {
    assert.equal(f.kind,"uncertain");
    assert.equal(f.reason,"lid_obscured");
    assert.equal(f.motion.gazeVector,null);
    assert.equal(f.motion.simulatedVector,null);
  }
  const [cols,rows]=frameCsv(t,b,"camera");
  assert.ok(rows.every(row=>row.length===cols.length));
  assert.equal(rows[50][cols.indexOf("prior_lid_evidence")],"eye_direction");
  assert.equal(rows[50][cols.indexOf("lid_review_active")],true);
  assert.ok(rows[50][cols.indexOf("left_upper_margin_ratio")]<.50);
  assert.equal(rows[41][cols.indexOf("lid_down")],true);
  assert.deepEqual(t,original);
  assert.deepEqual(run(t,false),a);
});

test("confirmed away gets a roll-adjusted simulated arrow and keeps the raw reason",()=>{
  const t=track(), a=run(t,false), b=run(t);
  assert.equal(b.lids.down,10);
  for (let i=40;i<50;i++) {
    const f=b.frames[i];
    assert.equal(a.frames[i].motion.simulatedVector,null);
    assert.equal(f.reason,a.frames[i].reason);
    assert.equal(f.kind,"away");
    assert.equal(f.motion.gazeVector,null);
    assert.ok(Math.abs(f.motion.simulatedVector[0]-1)<1e-9);
    assert.ok(Math.abs(f.motion.simulatedVector[1])<1e-9);
  }
});

test("one eye, missing margins, opposing socket shifts or high yaw block the downward arrow",()=>{
  for (const alter of [
    o=>o.right.iris_y=-.03, o=>o.fitted.lids.right.iris[1]=0,
    o=>o.right.vertical=null, o=>o.fitted.head[0]=27, o=>o.passes="forward",
    o=>o.fitted.lids.left.visible=.19, o=>o.left.opening=.06,
  ]) {
    const t=track();
    t.observations.slice(40,50).forEach(alter);
    assert.equal(run(t).lids.down,0,String(alter));
  }
});

test("low lids alone cannot create a downward look or split an established toward interval",()=>{
  const t=track();
  for (let i=40;i<50;i++) {
    t.gaze[i][1]=0;
    t.observations[i]={...t.observations[0],timestamp_ms:i*50};
  }
  t.gaze[49][1]=40;
  t.gaze[48][1]=40;
  const r=run(t);
  assert.equal(r.lids.down,0);
  assert.equal(r.lids.withheld,0);
  assert.deepEqual(r.spans,[{startMs:0,endMs:3500,kind:"toward"}]);
});

test("brief, symmetric or uncorroborated narrowing cannot delay a return",()=>{
  for (const alter of [
    o=>o.passes="reverse", o=>o.right.vertical=0, o=>o.left.vertical=null,
    (o,i)=>{if (i%2) o.right.status="narrow";},
  ]) {
    const t=track();
    t.observations.slice(50,54).forEach(alter);
    assert.equal(run(t).lids.withheld,0);
  }
});

test("old tracks and disabled socket mode fall back cleanly",()=>{
  const t=track();
  assert.equal(run(t,true,{socketDown:false}).lids,null);
  t.observations.forEach(o=>delete o.left.vertical);
  assert.equal(run(t).lids,null);
  assert.deepEqual(run(t).spans,run(t,false).spans);
});

test("optional frame labels apply only to scoring and honor calibration exclusions",()=>{
  const t=track();
  const options={durationMs:3500,departures:[2000],toleranceMs:100,cameraIntervals:[[200,500]]};
  const frameLabels=[{timeMs:600,label:"down"},{timeMs:2100,label:"down"},{timeMs:2500,label:"toward"}];
  const v=benchmark(t,{...options,frameLabels}).variants;
  assert.equal(v.lids.frameScores.excluded,1);
  assert.equal(v.lids.frameScores.confusion.down.down,1);
  assert.equal(v.lids.frameScores.confusion.toward.uncertain,1);
  assert.equal(v.review.frameScores.confusion.down.away,1);
  assert.equal(v.lids.unmatchedPerScorableMinute,0);
  assert.deepEqual(v.lids.disengagements,benchmark(t,options).variants.lids.disengagements);
});
