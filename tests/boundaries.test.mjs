import test from "node:test";
import assert from "node:assert/strict";
import {profileEndpoints} from "../web/engagement.mjs";
import {compareIntervals} from "../web/intervals.mjs";
import {settle,smoothAngles} from "../web/stabilize.mjs";

test("profile support cannot extend measured time or manufacture an overlap",()=>{
  const frames=Array.from({length:9},(_,i)=>({
    time:200+i*40,end:240+i*40,raw:i<3?"toward":"uncertain",kind:i<3?"toward":"uncertain",
    support:i<3?"two_eyes":"none",reason:i<3?"eye_direction":"profile_consensus",filtered:i<3?10:null,
    obs:{head:{source:"profile_retry",yaw_deg:2,pitch_deg:8},passes:i<3?"crop_pair":"missing"}
  }));
  const original=[{startMs:0,endMs:320,endReason:"unobservable"}];
  const [event]=profileEndpoints(original,frames,20);
  assert.equal(event.endMs,400);
  assert.equal(event.observedEndMs,original[0].endMs);
  assert.equal(event.unobservedMs,80);
  assert.equal(compareIntervals([event],[[330,380]],500,[],500,original).tp,0);
  for(const alt of [{raw:"away"},{obs:null},{inferred:true},{time:321}]) {
    const copy=frames.map((f,k)=>k===3?{...f,...alt}:f);
    assert.deepEqual(profileEndpoints(original,copy,20),original);
  }
});
test("extra stabilization preserves gaps, source changes and abrupt movement",()=>{
  const row=(time,x,group=1)=>({time,point:[x,0],weight:1,group});
  for(const mid of [null,row(40,1,2),row(40,12)]) {
    const batch=[row(0,0),mid,row(80,20)];
    assert.deepEqual(settle(batch,100),smoothAngles(batch,100));
  }
  const quiet=[row(0,0),row(40,2),row(80,0)];
  assert.ok(settle(quiet,100)[1][0]<smoothAngles(quiet,100)[1][0]);
  assert.deepEqual(settle(quiet,0),quiet.map(x=>x.point));
});
