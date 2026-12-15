import assert from "node:assert/strict";
import {test} from "node:test";
import {compareEvents, parseTimes, tolerances} from "../web/validation.mjs";
import {detectGaze, gazeAt} from "../web/gaze.mjs";
import {frameCsv, comparisonCsv, runCsv} from "../web/diagnostics.mjs";
import {summarize} from "../web/metrics.mjs";

const events = values => values.map(startMs => ({startMs}));

test("reference input accepts decimals, minutes and seconds in any order", () => {
  assert.deepEqual(parseTimes("2:05.003, 6.2; 0:04\n0.050", 126000), [50, 4000, 6200, 125003]);
  for (const invalid of ["", "0:60", "12.0342", "-1", "no", "1 0:01", "4:01"]) {
    assert.throws(() => parseTimes(invalid, 125000));
  }
});

test("one-to-one matching maximizes hits before minimizing total error", () => {
  // Greedy nearest matching would pair 1500 with 1600 and strand 2400.
  const a = compareEvents(events([1600, 600]), [2400, 1500], 1000);
  assert.deepEqual(a.rows.map(r => r.errorMs), [-900, -800]);
  assert.equal(a.maeMs, 850);
  const b = compareEvents(events([1010, 1200, 1300]), [1000, 1290], 500);
  assert.equal(b.tp, 2);
  assert.equal(b.fp, 1);
  assert.equal(b.fn, 0);
  assert.equal(b.maeMs, 10);
  assert.equal(b.f1, 0.8);
});

test("a detection cannot match two labels, even at the tolerance boundary", () => {
  const result = compareEvents(events([1500]), [1000, 2000], 500);
  assert.equal(result.tp, 1);
  assert.equal(result.fn, 1);
  assert.equal(result.recall, 0.5);
  assert.equal(compareEvents(events([1501]), [1000], 500).tp, 0);
  assert.equal(compareEvents([], [10], 500).precision, null);
  assert.equal(compareEvents([], [10], 500).maeMs, null);
  assert.equal(compareEvents([], [], 500).f1, null);
});

function fixture(offsets) {
  const samples = offsets.map((yaw, i) => yaw == null ? [i * 50] : [i * 50, yaw, 0]);
  const obs = samples.map(([timestamp_ms, yaw]) => ({
    timestamp_ms, head: yaw == null ? null : {source: "face_mesh", yaw_deg: 0, pitch_deg: 0},
    eyes: yaw == null ? null : {eyes_used: 2},
    left: {status: "ok", opening: 0.4, iris_y: 0},
    right: {status: "ok", opening: 0.4, iris_y: 0},
  }));
  return {samples, obs, detect: (useDownward = true) =>
    detectGaze(samples, samples.length * 50, "camera", obs, useDownward)};
}

const repeat = (value, n = 10) => Array(n).fill(value);

test("sustained two-eye evidence can resolve borderline directions without a prior state", () => {
  const f = fixture([...repeat(21), ...repeat(26)]);
  const r = f.detect();
  assert.equal(r.events[0].startMs, 500);
  assert.equal(r.frames[0].support, "borderline");
  assert.equal(r.frames[0].kind, "toward");
  assert.equal(r.frames.at(-1).kind, "away");
  f.obs.forEach(o => o.eyes.eyes_used = 1);
  assert.equal(f.detect().observableMs, 0);
});

test("one-frame spikes, persistent angular ties and narrow eyes cannot start a look", () => {
  const f = fixture([...repeat(40), 0, ...repeat(40), ...repeat(23)]);
  const result = f.detect();
  assert.equal(result.events.length, 0);
  assert.equal(result.frames[10].filtered, 40);
  assert.equal(result.frames.at(-1).kind, "uncertain");
  const b = fixture(repeat(0));
  b.obs.forEach(o => { o.left.opening = o.right.opening = 0.11; });
  assert.equal(b.detect().observableMs, 0);
});

test("a bilateral downward cue requires a baseline and matching iris displacement", () => {
  const f = fixture([...repeat(2, 40), ...repeat(23)]);
  for (const o of f.obs.slice(40)) {
    o.left.opening = o.right.opening = 0.2;
    o.left.iris_y = o.right.iris_y = 0.08;
  }
  assert.equal(f.detect().events[0].startMs, 2000);
  assert.equal(f.detect().frames[40].motion.gazeVector,null);
  assert.ok(f.detect().frames[40].motion.headVector);
  assert.equal(f.detect(false).events.length, 0);
  for (const o of f.obs) o.left.iris_y = 0;
  assert.equal(f.detect().events.length, 0);
  assert.equal(fixture(repeat(23)).detect().baseline, null);
});

test("long gaps count at first away time and short gaps preserve observed onsets", () => {
  const f = fixture([...repeat(38), null, null, ...repeat(0), ...repeat(null, 6), ...repeat(40)]);
  const r = f.detect();
  assert.equal(r.events[0].startMs, 1400);
  assert.equal(r.intervals[0].startObserved, true);
  assert.deepEqual(r.candidates, [{startMs: 1100, endMs: 1400}]);
  assert.equal(summarize(r.intervals, 0, r.durationMs).interruptions, 1);
});

test("inferred gaps inside sustained profiles are identified and excluded from coverage", () => {
  const f = fixture([...repeat(0), ...repeat(null)]);
  for (const o of f.obs.slice(10)) {
    if (o.timestamp_ms !== 700) o.head = {source: "pose_profile", yaw_deg: 65};
  }
  const r = f.detect();
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].inferredMs, 50);
  assert.equal(r.inferredMs, 50);
  assert.equal(r.observableMs, 950);
  assert.equal(r.frames[14].decision, "profile_bridge");
  assert.equal(gazeAt(r.spans, 700).kind, "away");
  for (const o of f.obs.slice(10)) o.timestamp_ms += 1;
  assert.equal(f.detect().events.length, 0);
});

test("a torso location alone cannot establish a look or a departure", () => {
  const f = fixture(repeat(null));
  f.obs.forEach(o => { o.body = {center_x: 0.5, center_y: 0.4}; });
  assert.equal(f.detect().observableMs, 0);
  assert.equal(f.detect().events.length, 0);
});

test("CSV columns line up and comparison leaves detector output unchanged", () => {
  const f = fixture([...repeat(0), ...repeat(50)]);
  const result = f.detect();
  const saved = JSON.stringify(result);
  const scores = tolerances.map(tol => compareEvents(result.events, [500, 750], tol));
  for (const [headings, rows] of [frameCsv({gaze: f.samples}, result, "camera"),
    comparisonCsv(scores, "camera", false), runCsv({processed: 20, timingsSeconds: {decode: 1}})]) {
    assert.ok(rows.length);
    assert.ok(rows.every(row => row.length === headings.length));
  }
  assert.equal(JSON.stringify(result), saved);
});

function dip(n=14) {
  const f = fixture([...repeat(0,40), ...repeat(null,n), ...repeat(0)]);
  for (const [i,o] of f.obs.entries()) {
    const down = i>=40 && i<40+n;
    o.head = {source:"face_mesh", yaw_deg:0, pitch_deg:down ? -8 : 0};
    for (const eye of [o.left,o.right]) {
      eye.width_px=24;
      if (down) Object.assign(eye,{opening:0.08,iris_y:0.06,status:"narrow"});
    }
  }
  return f;
}

test("sustained bilateral descent with head dip survives missing angle without a fake vector", () => {
  const f = dip(), r=f.detect();
  assert.equal(r.events.length,1);
  assert.equal(r.events[0].startMs,2000);
  assert.equal(r.frames[45].reason,"downward_sequence");
  assert.equal(r.frames[45].kind,"away");
  assert.equal(r.frames[45].motion.gazeVector,null);
  assert.ok(!r.frames[45].focused);
  assert.equal(f.detect(false).events.length,0);
  assert.equal(detectGaze(f.samples,3200,"left",f.obs).frames[45].reason==="downward_sequence",false);
});

test("blinks, closed lids, missing eye, mismatched tracking and lid motion alone are insufficient", () => {
  assert.equal(dip(7).detect().events.length,0);
  for (const invalidate of [o=>o.head.pitch_deg=0,o=>o.left.iris_y=0,o=>o.left.opening=0,
    o=>o.right=null,o=>o.passes="head_conflict",o=>o.reason="subject_rejected"]) {
    const f=dip();
    f.obs.slice(40,54).forEach(invalidate);
    assert.equal(f.detect().events.length,0);
  }
});

test("stable binocular windows stop at missing data and exclude rapid scanning within the cone", () => {
  const f=fixture([...repeat(0,10),null,...repeat(0,10)]);
  const r=f.detect();
  assert.deepEqual(r.focus,[{startMs:0,endMs:500},{startMs:550,endMs:1050}]);
  const moving=fixture(Array.from({length:20},(_,i)=>i%2?9:-9)).detect();
  assert.equal(moving.focus.length,0);
  assert.equal(moving.intervals.length,1);
  f.obs.forEach(o=>o.eyes={eyes_used:1});
  assert.equal(f.detect().focus.length,0);
});

test("only stable two-pass centered eyes resolve a borderline upward pitch", () => {
  function trial(change=()=>{}, n=10, reference="camera") {
    const f=fixture([...repeat(0,40), ...repeat(0,n)]);
    for (const [i,o] of f.obs.entries()) {
      if (i<40) continue;
      Object.assign(o,{passes:"both",forward_direction:[0,24],backward_direction:[0,24]});
      o.head.pitch_deg=25;
      for (const eye of [o.left,o.right]) Object.assign(eye,{
        horizontal:0.02,vertical:0.01,width_px:22,lid_error:0.01,center_error:0.005});
      f.samples[i][2]=24;
      change(o,f.samples[i],i);
    }
    return detectGaze(f.samples,f.samples.length*50,reference,f.obs).frames.at(-1);
  }
  assert.equal(trial().reason,"pitch_tie");
  assert.equal(trial().kind,"toward");
  for (const change of [o=>o.passes="forward",o=>o.left.lid_error=0.08,
      o=>o.right.center_error=0.1,o=>o.left.horizontal=0.2,
      o=>o.backward_direction=[5,24],(o,s)=>s[2]=30,
      (o,s,i)=>s[1]=i%2 ? 4 : -4]) {
    assert.notEqual(trial(change).reason,"pitch_tie");
  }
  assert.notEqual(trial(undefined,4).reason,"pitch_tie");
  assert.notEqual(trial(undefined,10,"above").reason,"pitch_tie");
});

function gradualLook(change=()=>{}, enabled=true) {
  const f=fixture([...repeat(0,40), ...repeat(0,8), ...repeat(null,12)]);
  for (const [i,o] of f.obs.entries()) {
    o.head={source:"face_mesh",yaw_deg:4,pitch_deg:18,roll_deg:30};
    o.passes=i<48 ? "both" : "missing";
    for (const e of [o.left,o.right]) {
      Object.assign(e,{width_px:22,lid_error:0.01,center_error:0.01,
        opening:i<40 ? 0.4 : i<48 ? 0.3 : 0.09,
        iris_y:i<40 ? -0.04 : i<48 ? -0.02 : 0.04,
        status:i<48 ? "ok" : "narrow"});
    }
    change(o,i);
  }
  return f.detect(enabled);
}

test("a gradual binocular descent with level head overrides toward and simulates down separately",()=>{
  const r=gradualLook();
  const frame=r.frames[40];
  assert.equal(frame.kind,"away");
  assert.equal(frame.reason,"downward_gradual");
  assert.equal(frame.motion.gazeVector,null);
  assert.equal(frame.focused,undefined);
  assert.ok(Math.abs(frame.motion.simulatedVector[0]-0.5)<1e-6);
  assert.ok(Math.abs(frame.motion.simulatedVector[1]+Math.sqrt(3)/2)<1e-6);
  assert.deepEqual(r.events.map(e=>e.startMs),[2000]);
  const off=gradualLook(undefined,false);
  assert.equal(off.frames[40].kind,"toward");
  assert.equal(off.frames[40].motion.simulatedVector,null);
});

test("no early downward estimate across a blink, unilateral shift, missing tracking or conflict",()=>{
  for (const change of [
    (o,i)=>{if(i>=40)o.left.iris_y=-0.04;},
    (o,i)=>{if(i>=48)o.left.opening=0;},
    (o,i)=>{if(i===44)o.head=null;},
    (o,i)=>{if(i===52)o.passes="head_conflict";},
    (o,i)=>{if(i>=55)for(const e of [o.left,o.right])e.opening=0.4;},
  ]) {
    const r=gradualLook(change);
    assert.ok(!r.frames.some(f=>f.reason==="downward_gradual"));
    assert.equal(r.frames[40].motion.simulatedVector,null);
  }
});
