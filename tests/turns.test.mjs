import {test} from "node:test";
import assert from "node:assert/strict";
import {detectGaze} from "../web/gaze.mjs";
import {prediction} from "../web/framescore.mjs";
import {frameCsv, comparisonCsv} from "../web/diagnostics.mjs";
import {benchmark} from "../tools/compare.mjs";

function fixture(side = 1, before = 3, missing = 2, after = 6) {
  const gaze = [], observations = [];
  function add(n, yaw, visible = true) {
    for (let i = 0; i < n; i++) {
      const time = gaze.length * 50, head = yaw ? side * 50 : 0;
      const eye = {status:"ok",width_px:30,opening:.4,iris_y:0};
      gaze.push(visible ? [time, side * yaw, 0] : [time]);
      observations.push({timestamp_ms:time,
        head:{source:"face_mesh", yaw_deg:head, pitch_deg:0}, fitted:{head:[head,0]},
        reason:visible ? "binocular" : "eyes_unusable", passes:visible ? "both" : "missing",
        eyes:visible ? {eyes_used:2} : null, left:visible ? eye : null, right:visible ? eye : null});
    }
  }
  add(12,0);
  add(before,40);
  add(missing,40,false);
  add(after,40);
  add(12,0);
  return {gaze,observations};
}

const run = (t, sideTurns = true, reference = "camera", fit = true) => detectGaze(t.gaze,
  t.gaze.at(-1)[0]+50, reference, t.observations, true,true,true,false,true,
  {estimator:"geometry", sideTurns, supportedGapsOnly:true, fit});

test("a fitted profile connects measured left or right turns without inventing gaze angles", () => {
  for (const side of [1,-1]) {
    const t = fixture(side), copy = structuredClone(t);
    const old = run(t,false), r = run(t);
    assert.deepEqual(t,copy);
    assert.equal(old.turns,null);
    assert.equal(old.events[0].startMs,850);
    assert.deepEqual(r.turns,{count:2,ms:100});
    assert.equal(r.events.length,1);
    assert.equal(r.events[0].startMs,600);
    assert.equal(r.events[0].endMs,1150);
    assert.equal(r.events[0].inferredMs,100);
    assert.equal(r.observableMs,r.durationMs-100);
    assert.equal(prediction(r.frames,775),"uncertain");
    const [headers,rows] = frameCsv(t,r,"camera");
    for (const i of [15,16]) {
      const f = r.frames[i];
      assert.equal(f.kind,"away");
      assert.equal(f.motion.gazeVector,null);
      assert.equal(f.motion.simulatedVector,null);
      assert.equal(rows[i][headers.indexOf("side_turns_active")],true);
      assert.equal(rows[i][headers.indexOf("evidence")],"turn_bridge");
      assert.equal(rows[i][headers.indexOf("inferred")],true);
    }
  }
});

test("multiple missing runs preserve measured dwell, and insufficient dwell cannot bridge a turn", () => {
  const t = fixture(1,3,1,8);
  t.gaze[17].length = 1;
  t.observations[17] = {...t.observations[15],timestamp_ms:850};
  t.observations[16].eyes.eyes_used=1;
  t.observations[16].passes="reverse";
  const r = run(t);
  assert.equal(r.events[0].startMs,600);
  assert.equal(r.events[0].inferredMs,100);
  for (const short of [fixture(1,2,2,1),fixture(1,3,2,0)]) {
    assert.equal(run(short).events.length,0);
    assert.equal(run(short).turns.count,0);
    assert.deepEqual(run(short).spans,run(short,false).spans);
  }
});

test("invalid or conflicting evidence, absent fits and long gaps leave the old classification intact", () => {
  for (const change of [
    t=>t.observations[15].passes="conflict",
    t=>t.observations[16].reason="subject_rejected",
    t=>t.observations[15].reason="blink",
    t=>t.observations[16].head.source="pose",
    t=>t.observations[15].fitted.head[0]=39,
    t=>t.observations[14].fitted.head[0]=39,
    t=>t.observations[15].reverse_yaw=-50,
    t=>t.observations.slice(14,18).forEach(o=>o.fitted.head[0]=43),
    t=>t.observations[17].fitted.head[0]=-50,
    t=>t.observations[17].passes="head_conflict",
    t=>t.observations[16].fitted=null,
    t=>t.observations.slice(12,15).forEach(o=>o.passes="forward"),
    t=>t.gaze[17][1]=-40,
    t=>t.gaze[17][1]=NaN,
    t=>t.gaze[17][1]=0,
    t=>{for (let i=16;i<t.gaze.length;i++) {
      t.gaze[i][0]+=130; t.observations[i].timestamp_ms+=130;
    }},
  ]) {
    const t=fixture();
    change(t);
    assert.equal(run(t).turns.count,0,String(change));
    assert.deepEqual(run(t).spans,run(t,false).spans,String(change));
  }
  assert.equal(run(fixture(1,3,3)).turns.count,0);
  assert.equal(run(fixture(),true,"left").turns,null);
  assert.equal(run(fixture(),true,"camera",false).turns,null);
});

test("interval labels change comparison scores only and the CSV identifies both boundaries", () => {
  const t=fixture(), durationMs=t.gaze.length*50;
  const replay = pair => benchmark(t,{durationMs,awayIntervals:[pair],toleranceMs:50}).variants;
  const {turns, lids}=replay([625,1100]), other=replay([100,250]).turns;
  assert.equal(turns.awayIntervals.tp,1);
  assert.equal(lids.awayIntervals.tp,0);
  assert.equal(other.awayIntervals.tp,0);
  assert.equal(turns.observableMs,other.observableMs);
  assert.deepEqual(turns.fullClipDiagnostics,other.fullClipDiagnostics);
  assert.equal(turns.disengagements.total,other.disengagements.total);
  const [cols,rows]=comparisonCsv([{...turns.awayIntervals,target:"intervals"}],"camera",true);
  assert.equal(rows[0].length,cols.length);
  assert.equal(rows[0][cols.indexOf("end_error_ms")],50);
  assert.equal(rows[0][cols.indexOf("interval_iou")],475/550);
});

test("longer gaps need reverse head support, profile evidence and two readings afterward", () => {
  const t = fixture(-1, 3, 3, 4);
  t.observations[14].fitted.head[0] = -42;
  assert.equal(run(t).turns.count,0);
  t.observations[16].reverse_yaw = -48;
  assert.equal(run(t).events[0].inferredMs,150);
  t.observations[19].passes = "head_conflict";
  assert.equal(run(t).turns.count,0);

  const tooLong = fixture(1,3,5,5);
  for (const o of tooLong.observations.slice(15,20)) {
    o.fitted.head[0] = 42;
    o.reverse_yaw = 48;
  }
  assert.equal(run(tooLong).turns.count,0);
});
