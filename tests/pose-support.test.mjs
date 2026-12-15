import {test} from "node:test";
import assert from "node:assert/strict";
import {detectGaze} from "../web/gaze.mjs";

function replay(source, yaw, yaws, useMesh=true) {
  const observations = [], samples = [];
  for (let t=0; t<1000; t+=50) {
    samples.push(t<400 ? [t,0,0] : [t]);
    observations.push(t<400 ? {timestamp_ms:t} : {
      timestamp_ms:t, head:{source,yaw_deg:yaw,pitch_deg:0,roll_deg:0},
      reason:"profile_consensus", passes:"missing",
      tracking:yaws ? {crop:{status:"accepted", yaws}} : {},
    });
  }
  return detectGaze(samples,1000,"camera",observations,true,true,true,true,useMesh);
}

test("moderate profile estimates remain available, but every crop must qualify for a sustained turn", () => {
  for (const side of [-1,1]) {
    const moderate = replay("profile_retry",side*40,[side*38,side*42]);
    assert.equal(moderate.events.length,0);
    assert.equal(moderate.frames.at(-1).obs.head.yaw_deg,side*40);
    assert.equal(replay("profile_retry",side*58,[side*53,side*63]).events.length,0);
    assert.equal(replay("profile_retry",side*58,[side*55,side*61]).events.length,1);
  }
});

test("an interpolated pose never provides head or gaze evidence on its own", () => {
  for (const mesh of [true,false]) {
    const r = replay("temporal_3d",75,null,mesh);
    assert.equal(r.events.length,0);
    assert.equal(r.observableMs,400);
    for (const f of r.frames.slice(8)) {
      assert.equal(f.obs.head,null);
      assert.equal(f.obs.temporalHead.yaw_deg,75);
      assert.equal(f.motion.headVector,null);
      assert.equal(f.motion.gazeVector,null);
      assert.equal(f.kind,"uncertain");
    }
  }
});

test("a reverse head conflict cannot trigger a profile or leak a stale gaze through any estimator", () => {
  for (const mesh of [false,true]) for (const estimator of ["legacy","geometry","adaptive"]) {
    const samples = [], observations = [];
    for (let t=0; t<1000; t+=50) {
      samples.push(t<400 ? [t,0,0] : t<700 ? [t,65,0] : [t]);
      observations.push(t<400 ? {timestamp_ms:t} : {timestamp_ms:t, reason:"profile_consensus",
        passes:"head_conflict", head:{source:"profile_retry",yaw_deg:65,pitch_deg:0}});
    }
    const r = detectGaze(samples,1000,"camera",observations,true,true,true,true,mesh,{estimator});
    assert.equal(r.events.length,0);
    assert.equal(r.observableMs,400);
    assert.ok(r.frames.slice(8).every(f => !f.motion.headVector && !f.motion.gazeVector));
    assert.deepEqual(samples[8],[400,65,0]);
  }
});

test("a weak same-side crop may sit inside an inferred gap but cannot add measured time", () => {
  function check(weak, n=5) {
    const rows = [], obs = [];
    for (let i=0; i<8+n; i++) {
      const t=i*50, angle=i===10?weak:65;
      rows.push(i<8?[t,0,0]:[t]);
      obs.push(i<8?{timestamp_ms:t}:{timestamp_ms:t, reason:"profile_consensus",
        head:{source:"profile_retry",yaw_deg:angle,pitch_deg:0},
        tracking:{crop:{status:"accepted",yaws:[angle-1,angle+1]}}});
    }
    return detectGaze(rows,(8+n)*50,"camera",obs);
  }
  const bridged=check(53);
  assert.equal(bridged.events.length,1);
  assert.equal(bridged.frames[10].inferred,true);
  assert.equal(bridged.frames[10].motion.gazeVector,null);
  assert.equal(bridged.observableMs,600);
  assert.equal(check(53,4).events.length,0);
  for (const weak of [35,-53]) assert.equal(check(weak).events.length,0);
});
