import test from "node:test";
import assert from "node:assert/strict";
import {calibrate,resolve} from "../web/fusion.mjs";

const rows=Array.from({length:40},(_,i)=>[40*i,0,0]);
function observations() {
  return rows.map(([timestamp_ms])=>{
    const eye={opening:.3,iris_y:0,horizontal:0,status:"ok"};
    const p={quality:.9,x:0,y:0};
    return {timestamp_ms,passes:"both",head:{yaw_deg:0,pitch_deg:0},eyes:{eyes_used:2},
      left:eye,right:eye,pixels:{left:p,right:p,bearing:[0,1]}};
  });
}

test("calibration abstains on sparse clips, keeps raw angles and rejects conflicts",()=>{
  const obs=observations();
  assert.equal(calibrate(rows,obs.slice(0,29)),null);
  obs[0].passes="conflict";
  obs[1].pixels.left.y=.2;
  const data=calibrate(rows,obs);
  assert.equal(data.details[0],undefined);
  assert.equal(data.samples[1][2],-5);
  assert.equal(rows[1][2],0);
  assert.equal(data.details[2].down,false);
});

test("a persistent target needs bilateral descent, lowered lids and a conflicting cue",()=>{
  const obs=observations();
  for (const i of [1,2]) {
    obs[i].left.opening=.21;
    obs[i].pixels.left.y=.04;
  }
  delete obs[2].pixels.bearing;
  const data=calibrate(rows,obs);
  const frames=rows.map(([time])=>({time,end:time+40,reason:"elevation_conflict",raw:"uncertain"}));
  assert.equal(resolve(frames,data,false,23.5).downwardFrames,0);
  assert.equal(resolve(frames,data,true,23.5).downwardFrames,1);
  assert.equal(frames[1].reason,"pixel_down");
  assert.equal(frames[2].raw,"uncertain");
});

test("temporal inference requires agreeing flanks and stops at missing eyes",()=>{
  for (const gap of [true,false]) {
    const data=calibrate(rows,observations());
    const frames=rows.map(([time],i)=>i>=12 && i<17 ?
      {time,end:time+40,filtered:23.5,raw:"uncertain",reason:"angle_boundary"} :
      {time,end:time+40,filtered:5,raw:"toward",reason:"eye_direction",support:"two_eyes"});
    if (gap) data.details[14]=null;
    assert.equal(resolve(frames,data,true,23.5).resolved,gap?0:5);
  }
});
