import {test} from "node:test";
import assert from "node:assert/strict";
import {detectGaze} from "../web/gaze.mjs";
import {frameCsv} from "../web/diagnostics.mjs";

function sequence(runs, check=true) {
  const samples=[], obs=[];
  let t=0;
  for (const [duration, yaw, visibility=.8] of runs) {
    for (let ms=0;ms<duration;ms+=50,t+=50) {
      const lid={visible:visibility};
      const eye={status:"ok",opening:.36};
      const model={head:[0,0],error:.025,gaze:yaw===null?null:[yaw,0]};
      samples.push(yaw===null ? [t] : [t,yaw,0]);
      obs.push({timestamp_ms:t,head:{source:"face_mesh",yaw_deg:0,pitch_deg:0},
        eyes:yaw===null ? null : {eyes_used:2},left:eye,right:eye,passes:"both",
        mesh:model,fitted:{...model,sigma:1.5,lids:{left:lid,right:lid}}});
    }
  }
  const r=detectGaze(samples,t,"camera",obs,true,true,true,true,true,{fit:true,confirmReturns:check});
  const [names,rows]=frameCsv({gaze:samples},r,"camera");
  assert.ok(rows.every(x=>x.length===names.length));
  assert.equal(r.spans.reduce((n,s)=>n+s.endMs-s.startMs,0),t);
  return r;
}

test("a weak return stays visible as uncertain and cannot arm a second event",()=>{
  const runs=[[500,0],[500,45],[250,5,.27],[500,45]];
  const r=sequence(runs);
  assert.equal(r.events.length,1);
  assert.equal(r.rejected.length,1);
  assert.equal(r.frames[21].decision,"unconfirmed_return");
  assert.equal(r.frames[21].kind,"uncertain");
  assert.equal(r.observableMs,1500);
  assert.equal(sequence(runs,false).events.length,2);
});

test("a steady visible pair confirms re-engagement followed by a gap and departure",()=>{
  const r=sequence([[500,0],[500,45],[350,10],[400,null],[500,40]]);
  assert.deepEqual(r.events.map(e=>e.startMs),[500,1750]);
  assert.equal(r.events[1].gapMs,400);
  assert.equal(r.observableMs,1850);
  assert.equal(r.rejected.length,0);
  assert.equal(r.frames[30].motion.pattern,"unavailable");
});

test("missing eyes interrupt fixation evidence and no look can start inside a gap",()=>{
  const r=sequence([[400,40],[100,4],[250,null],[100,4],[400,40]]);
  assert.equal(r.events.length,0);
  assert.equal(r.frames.filter(f=>f.steadyPair).length,0);
});

test("angular movement separates rapid shifts, steady and smooth tracking candidates",()=>{
  const r=sequence([[400,0],[50,15],[50,17],[50,19],[50,21],[50,23]]);
  assert.equal(r.frames[6].motion.pattern,"fixation candidate");
  assert.equal(r.frames[8].motion.pattern,"rapid shift");
  assert.equal(r.frames.at(-1).motion.pattern,"smooth pursuit candidate");
});
