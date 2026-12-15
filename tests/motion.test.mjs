import {test} from "node:test";
import assert from "node:assert/strict";
import {detectGaze} from "../web/gaze.mjs";
import {HeadMotionTracker, EyeMotionTracker, unitVector} from "../web/motion.mjs";

function simulate(yawAt, headAt = yawAt) {
  const samples = [], observations = [];
  for (let t = 0; t < 2000; t += 50) {
    const yaw = yawAt(t), head = headAt(t);
    samples.push(yaw == null ? [t] : [t, yaw, 0]);
    observations.push({timestamp_ms:t, head:{source:"face_mesh",yaw_deg:head,pitch_deg:0},
      eyes:yaw == null ? null : {horizontal_offset:(yaw-head)/100,vertical_offset:0,eyes_used:2}});
  }
  return detectGaze(samples,2000,"camera",observations);
}

test("unit vectors point toward lens, right and up", () => {
  assert.deepEqual(unitVector(0,0),[0,0,1]);
  assert.equal(unitVector(90,0)[0],1);
  assert.equal(unitVector(0,90)[1],1);
  assert.equal(unitVector(null,0),null);
  assert.ok(Math.abs(Math.hypot(...unitVector(-25,47))-1)<1e-10);
});

test("each direct confirmed toward to away transition counts exactly once", () => {
  const r = simulate(t => Math.floor(t/500)%2 ? 36 : 0);
  assert.deepEqual(r.events.map(e => e.startMs),[500,1500]);
  assert.equal(simulate(() => 40).events.length,0);
  assert.equal(simulate(t => t===500 ? 40 : 0).events.length,0);
});

test("motion onset is separate from the confirmed away interval for eye and head turns", () => {
  const turn = t => Math.min(40,Math.max(0,(t-500)/10));
  for (const r of [simulate(turn),simulate(turn,()=>0)]) {
    assert.equal(r.events.length,1);
    assert.equal(r.events[0].motionMs,600);
    assert.equal(r.events[0].startMs,750);
    assert.equal(r.frames[12].motion.onset,true);
  }
});

test("compensation keeps fixation despite head motion", () => {
  const r = simulate(()=>0, t=>Math.min(30,t/20));
  assert.equal(r.events.length,0);
  assert.ok(r.frames[8].motion.fixation.stable);
  assert.ok(r.frames[8].motion.head.speed > 0);
  assert.ok(r.frames[8].motion.eyes.speed > 0);
  assert.ok(!r.frames.some(f => f.motion.fixation.departing));
});

test("no gaze vector through dropout and no movement backdating across gap", () => {
  const r = simulate(t=>t<500 ? 0 : t<600 ? null : 40,()=>0);
  assert.equal(r.frames[10].motion.gazeVector,null);
  assert.ok(r.frames[10].motion.headVector);
  assert.equal(r.events[0].motionMs,undefined);
});

test("motion uses elapsed time and resets across sources and missing frames", () => {
  const h = new HeadMotionTracker();
  const at = (t,yaw,source="face_mesh") => h.observe(t,{yaw_deg:yaw,pitch_deg:0,source});
  at(0,0); at(30,3);
  assert.equal(at(80,8).speed,100);
  assert.equal(at(100,10).acceleration,0);
  assert.equal(at(180,60,"pose_profile"),null);
  assert.equal(at(400,70,"pose_profile"),null);
  const e = new EyeMotionTracker();
  for (const [t,n] of [[0,2],[100,1]]) {
    assert.equal(e.observe(t,{eyes:{eyes_used:n,horizontal_offset:t/500,vertical_offset:0}}),null);
  }
});
