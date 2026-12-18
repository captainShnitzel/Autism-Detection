import test from "node:test";
import assert from "node:assert/strict";
import {movementReview} from "../web/movement.mjs";

function sample(fn,count=30) {
  const times=Array.from({length:count},(_,i)=>[40*i]);
  const track={gaze:times,scene:{camera:{width:1000,height:1000}}};
  const joints=Object.fromEntries(times.map(([t],i)=>[t,[0,1].map(k=>fn(i,k))]));
  const arms={durationMs:count*40,trackedMs:count*40,reach:[],gesture:[],joints};
  return {arms,track};
}
function arm(i,k){
  const x=k?.4:.25, y=.4, r=i<=5?.08:Math.min(.255,.08+.016*(i-5));
  return [[x,y],[x+.5*r,y+.018],[x+r,y]];
}
test("two outward hands count once and do not establish a caregiver target",()=>{
  const {track,arms}=sample(arm);
  const result=movementReview(track,arms);
  assert.equal(result.reach.length,1);
  assert.equal(result.reach[0].side,"both");
  assert.equal(result.reach[0].towardCaregiver,null);
  assert.deepEqual(arms.reach,[]);
  assert.deepEqual(movementReview(track,result).reach,result.reach);
  assert.equal(movementReview(track,{...arms,profileMs:100}).reach.length,0);
});
test("no reach from missing arms, translation or uniform zoom",()=>{
  for(const fn of [(i,k)=>k?null:arm(i,k),
      (i,k)=>arm(1,k).map(([x,y])=>[x+.01*i,y]),
      (i,k)=>arm(1,k).map(([x,y])=>[x*(.5+.03*i),y*(.5+.03*i)]),
      (i,k)=>i%3===0?null:arm(i,k)]) {
    const {track,arms}=sample(fn);
    assert.equal(movementReview(track,arms).reach.length,0);
  }
});
test("repeated supported folds form one gesture that stops at a reach",()=>{
  const {track,arms}=sample((i,k)=>k?null:[[.3,.4],[.4,.45],[(i%10<5)?.5:.31,.4]],50);
  arms.reach.push({side:"left",startMs:1500,endMs:1850,peakMs:1700});
  arms.gesture.push({side:"left",startMs:1500,endMs:1850});
  const before=structuredClone(arms);
  const result=movementReview(track,arms);
  assert.equal(result.gesture.length,1);
  assert.equal(result.gesture[0].endMs,1500);
  assert.deepEqual(arms,before);
});
