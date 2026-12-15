import {test} from "node:test";
import assert from "node:assert/strict";
import {enhanceMotion, trackMotion, unitVector} from "../web/motion.mjs";

function frame(t, gaze=0, head=0, shift=[0,0], roll=0) {
  const eye = {status:"ok", opening:.3};
  const lid = {visible:.8, iris:shift};
  return {time:t, raw:"toward", kind:"toward", reason:"eye_direction", offset:Math.abs(gaze),
    obs:{fitActive:true, head:{source:"face_mesh", yaw_deg:head, pitch_deg:0, roll_deg:roll},
      eyes:{eyes_used:2}, left:eye, right:eye, mesh:{lids:{left:lid,right:lid}}},
    motion:{gazeVector:unitVector(gaze,0), headVector:unitVector(head,0), pattern:"original"}};
}

test("fixation and compensation use elapsed time and both measured irises in camera axes",()=>{
  const times = [0,30,95,135,185,215];
  const frames = times.map(t=>frame(t,0,t/20,[0,t/2200],90));
  enhanceMotion(frames);
  assert.equal(frames.at(-2).motion.refined,"unclassified");
  assert.equal(frames.at(-1).motion.refined,"compensated fixation candidate");
  frames.at(-1).obs.mesh.lids.right = {visible:.8,iris:[0,-.15]};
  enhanceMotion(frames);
  assert.equal(frames.at(-1).motion.refined,"fixation candidate");
  assert.ok(frames.every(f=>f.motion.pattern==="original" && f.kind==="toward"));
});

test("only persistent rapid changes with head-relative support suggest saccades",()=>{
  for (const [type,label] of [["eye","saccade candidate"],["head","rapid gaze shift"],
                            ["spike","unclassified"],["gap","unclassified"]]) {
    const frames = [0,0,12,type==="spike" ? 0 : 13].map((g,i)=>
      frame(i*40,g,type==="head" ? g : 0,[g/130,0]));
    if (type==="gap") frames[3].time += 200;
    enhanceMotion(frames);
    assert.equal(frames[2].motion.refined,label);
    assert.equal(frames[3].motion.refined,"unclassified");
  }
});

test("smooth motion is distinct from fixation and never crosses ambiguous samples",()=>{
  const frames = Array.from({length:7},(_,i)=>frame(40*i,1.5*i));
  enhanceMotion(frames);
  assert.equal(frames.at(-1).motion.refined,"smooth pursuit candidate");
  for (const gap of [{kind:"uncertain"},{inferred:true},{reason:"blink"},{time:40},
                     {obs:{...frames[2].obs,passes:"conflict"}}]) {
    const run = frames.map(f=>({...f,motion:{...f.motion}}));
    Object.assign(run[2],gap);
    enhanceMotion(run);
    assert.equal(run.at(-1).motion.refined,"unclassified");
    if (gap.reason) assert.equal(run[2].motion.refined,"blink");
  }
});

test("a simulated downward arrow cannot become measured gaze or fixation",()=>{
  const f = {...frame(0),reason:"socket_down", kind:"away",raw:"away"};
  trackMotion([f],[[0,10,5]]);
  enhanceMotion([f]);
  assert.deepEqual(f.motion.simulatedVector,[0,-1]);
  assert.equal(f.motion.gazeVector,null);
  assert.equal(f.motion.refined,"unavailable");
});
