import {test} from "node:test";
import assert from "node:assert/strict";
import {detectGaze} from "../web/gaze.mjs";
import {cameraBias, chooseDirection, removeBias, socketDescent} from "../web/directions.mjs";
import {lastTowardBoundaries} from "../web/validation.mjs";
import {frameCsv} from "../web/diagnostics.mjs";

function observation(t=0) {
  const lid=()=>({visible:.8, iris:[0,0]});
  const eye=()=>({opening:.35,status:"ok",iris_y:0,width_px:20,lid_error:.01,center_error:.01});
  const model={head:[0,0],rotation:[[1,0,0],[0,1,0],[0,0,1]],error:.02,
    gaze:[0,20],lids:{left:lid(),right:lid()},sigma:2,
    candidate:{gaze:[0,20],spread:2,sigma:2}};
  return {timestamp_ms:t,head:{yaw_deg:0,pitch_deg:0,source:"face_mesh"},eyes:{eyes_used:2},
    left:eye(),right:eye(),passes:"both",forward_direction:[0,0],backward_direction:[0,0],
    fitted:model,mesh:model,fitActive:true};
}

test("confidence blend can correct a large bias, downweights poor fits and withholds unresolved conflicts",()=>{
  const row=[0,0,0],o=observation();
  const good=chooseDirection(row,o,"adaptive");
  assert.ok(good.row[2]>3 && good.row[2]<20);
  o.mesh.candidate.sigma=6;
  assert.ok(chooseDirection(row,o,"adaptive").weight<good.weight);
  o.mesh.candidate.sigma=2;
  o.mesh.candidate.gaze=[0,30];
  assert.equal(chooseDirection(row,o,"adaptive").source,"model_conflict");
  assert.deepEqual(chooseDirection(row,o,"independent").row,[0,0,30]);
  assert.deepEqual(row,[0,0,0]);
});

test("only aligned, reliable independent pairs can supply missing measurements",()=>{
  const o=observation();
  assert.deepEqual(chooseDirection([0],o,"adaptive").row,[0,0,20]);
  assert.deepEqual(chooseDirection([50],o,"adaptive").row,[50]);
  o.passes="head_conflict";
  assert.deepEqual(chooseDirection([0],o,"adaptive").row,[0]);
  o.passes="both";
  o.mesh.lids.left.visible=.25;
  assert.deepEqual(chooseDirection([0],o,"adaptive").row,[0]);
});

test("camera offset rotates with the head, is restricted to visible steady windows and rejects inconsistent anchors",()=>{
  const obs=Array.from({length:14},(_,i)=>observation(i*50));
  const samples=obs.map((o,i)=>[o.timestamp_ms,0,i<7 ? 12 : -12]);
  const bias=cameraBias(samples,obs,[[0,350]]);
  assert.equal(bias.active,true);
  assert.ok(Math.abs(bias.offset[1]-12)<1e-6);
  assert.equal(cameraBias(samples,obs,[[0,350],[350,700]]).active,false);
  const rotated=observation();
  rotated.mesh.rotation=[[0,-1,0],[1,0,0],[0,0,1]];
  const corrected=removeBias([0,-12,0],rotated,bias.offset);
  assert.ok(Math.hypot(...corrected.slice(1))<1e-6);
  assert.deepEqual(removeBias([0],rotated,bias.offset),[0]);
  obs[2].mesh.lids.right.visible=.1;
  assert.equal(cameraBias(samples,obs,[[0,350]]).active,false);
  assert.equal(cameraBias(samples,obs,[]),null);
});

function sequence(n=12, configure=()=>{}) {
  return Array.from({length:40+n},(_,i)=>{
    const time=i*50, obs=observation(time);
    const f={time,end:time+50,obs,reason:"eye_direction",raw:"toward",offset:0};
    for (const k of ["left","right"]) {
      if (i>=40) {
        obs[k].opening=.16;
        obs.mesh.lids[k].iris=[0,-.05];
        obs.mesh.lids[k].visible=.3;
      }
    }
    if (i>=40) configure(f,i-40);
    return f;
  });
}

test("head-relative descent requires sustained displacement of both eyes and preserves a corroborated camera look",()=>{
  assert.equal(socketDescent(sequence()).count,12);
  assert.equal(socketDescent(sequence(3)).count,0);
  for (const mutate of [
    f=>f.obs.mesh.lids.left.iris[1]=0, f=>f.obs.left.opening=.35,
    f=>f.reason="blink", f=>f.obs.passes="conflict", f=>f.steadyPair=true,
    f=>f.obs.mesh.lids.left.visible=.05, f=>f.obs.left.status="geometry",
    f=>f.obs.mesh.lids.right.iris=null, f=>f.obs.reason="subject_rejected"
  ]) assert.equal(socketDescent(sequence(8,mutate)).count,0);
  assert.equal(socketDescent(sequence(7,(f,i)=>{if(i===3) f.reason="blink";})).count,0);
});

test("pixel assistance follows the pixel toggle",()=>{
  const frames=sequence(6);
  for (const f of frames) {
    f.obs.pixels={};
    for(const k of ["left","right"]) {
      const low=f.time>=2000;
      f.obs.pixels[k]={y:low ? .06 : 0,quality:.7};
      if(low) f.obs.mesh.lids[k].iris[1]=-.015;
    }
  }
  assert.equal(socketDescent(frames,false).count,0);
  assert.equal(socketDescent(frames,true).count,6);
});

test("replay preserves raw evidence, emits dashed arrows and rejects a partial reopening",()=>{
  const a=sequence();
  const reopening=sequence(0).slice(0,12);
  for (const f of reopening) {
    f.obs.left.opening=f.obs.right.opening=.2;
    f.obs.timestamp_ms+=a.length*50;
  }
  const obs=[...a,...reopening].map(f=>f.obs);
  for (const o of obs) {
    delete o.fitActive;
    o.fitted.gaze=[0,0];
    o.fitted.candidate.gaze=[0,0];
  }
  const samples=obs.map(o=>[o.timestamp_ms,0,0]);
  const before=JSON.stringify([samples,obs]);
  const run=options=>detectGaze(samples,obs.length*50,"camera",obs,true,true,true,true,true,options);
  const control=run({});
  assert.equal(control.events.length,0);
  const r=run({estimator:"adaptive",socketDown:true,enhancedMotion:true});
  assert.equal(r.events.length,1);
  assert.equal(r.frames[43].reason,"socket_down");
  assert.equal(r.frames[43].motion.gazeVector,null);
  assert.equal(r.frames[43].motion.simulatedVector[1],-1);
  assert.equal(r.rejected.length,1);
  assert.equal(r.frames.at(-1).kind,"uncertain");
  assert.ok(!r.frames.at(-1).focused);
  assert.ok(r.focus.every(f=>f.endMs<=2000));
  const [columns,rows]=frameCsv({gaze:samples},r,"camera");
  assert.ok(rows.every(row=>row.length===columns.length));
  assert.equal(JSON.stringify([samples,obs]),before);
  assert.deepEqual(run({}).spans,control.spans);
});

test("gap timing sensitivity preserves all original departure events",()=>{
  const events=[{startMs:700,gapMs:300},{startMs:1400}];
  assert.deepEqual(lastTowardBoundaries(events),[{startMs:400},{startMs:1400}]);
  assert.equal(events[0].startMs,700);
});

test("a rejected head fit cannot reuse a stale forward gaze or supply a profile",()=>{
  const obs=Array.from({length:12},(_,i)=>observation(50*i));
  for (const o of obs) {
    o.passes="head_conflict";
    o.fitted.head=[65,0];
  }
  const samples=obs.map(o=>[o.timestamp_ms,0,0]);
  const r=detectGaze(samples,600,"camera",obs,true,true,true,true,true,{estimator:"adaptive"});
  assert.equal(r.observableMs,0);
  assert.ok(r.frames.every(f=>!f.motion.gazeVector && !f.motion.headVector));
  assert.deepEqual(chooseDirection([0,0,0],obs[0],"adaptive").row,[0]);
});
