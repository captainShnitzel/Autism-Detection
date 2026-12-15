import test from "node:test";
import assert from "node:assert/strict";
import {detectGaze} from "../web/gaze.mjs";
import {frameCsv} from "../web/diagnostics.mjs";

test("3D contributes to usable readings and leaves the input and missing directions untouched",()=>{
  const gaze=Array.from({length:24},(_,i)=>i===4?[132]:[33*i,1,2]);
  const observations=gaze.map(([timestamp_ms])=>({
    timestamp_ms, head:{yaw_deg:2,pitch_deg:2,source:"face_mesh"},
    mesh:{head:[4,3],error:.025,gaze:[1,-3]}
  }));
  const track={gaze,observations}, original=structuredClone(track);
  const result=detectGaze(gaze,792,"camera",observations);
  assert.equal(result.meshPairs,23);
  assert.equal(result.frames[4].offset,null);
  assert.equal(result.frames[0].obs.head.yaw_deg,4);
  assert.ok(result.frames[0].obs.meshAngles[2]<2);
  assert.deepEqual(track,original);
  const plain=detectGaze(gaze,792,"camera",observations,true,true,true,true,false);
  assert.equal(plain.meshHeads,0);
  assert.equal(plain.frames[0].obs.head.yaw_deg,2);
  const [headers,rows]=frameCsv(track,result,"camera");
  assert.ok(rows.every(row=>row.length===headers.length));
});
