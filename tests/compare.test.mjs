import assert from "node:assert/strict";
import {test} from "node:test";
import {benchmark} from "../tools/compare.mjs";
import {parseCameraIntervals, exclusionMask} from "../web/validation.mjs";

test("camera windows use decimal seconds or mm:ss and reject invalid or overlapping intervals", () => {
  const parse = text => parseCameraIntervals(text, 70000);
  assert.deepEqual(parse("  "), []);
  assert.deepEqual(parse("1:00.4 – 1:01; 3-4, 1.25-3\n8-9"), [
    [1250,3000], [3000,4000], [8000,9000], [60400,61000],
  ]);
  for (const text of ["1", "1-2-3", "-2", "2-2", "3-2", "0-71", "0-1:70", "1-5 4-7", ","]) {
    assert.throws(() => parse(text));
  }
});

function fixture() {
  const gaze = [], observations = [];
  for (const [yaw, length] of [[40,600], [0,600], [null,400], [0,600], [40,600],
    [0,600], [40,600], [null,600]]) {
    for (let i = 0; i < length; i += 50) {
      const t = gaze.length * 50;
      gaze.push(yaw == null ? [t] : [t, yaw, 0]);
      const eye = {status: "ok", opening: .35, iris_y: 0};
      observations.push({timestamp_ms: t, head: yaw == null ? null : {source:"face_mesh", yaw_deg:0, pitch_deg:0},
        eyes: yaw == null ? null : {eyes_used:2}, left: {...eye}, right: {...eye}});
    }
  }
  return {gaze, observations};
}

const params = {durationMs:4600, departures:[2250, 3200], toleranceMs:100};

test("interval benchmarks default to 500 ms and preserve explicit tolerances and point defaults",()=>{
  const args={durationMs:4600,awayIntervals:[[1800,2800]],history:false};
  const track=fixture();
  const report=benchmark(track,args);
  assert.equal(report.toleranceMs,500);
  assert.equal(report.variants.opening.awayIntervals.toleranceMs,500);
  for (const ms of [0,250,1000]) {
    assert.equal(benchmark(track,{...args,toleranceMs:ms}).variants.opening.awayIntervals.toleranceMs,ms);
  }
  assert.equal(benchmark(track,{durationMs:4600,departures:[1800],history:false}).toleranceMs,1000);
});

test("reference times only affect scoring, and resumptions stay separate from observed onsets", () => {
  const track = fixture(), before = JSON.stringify(track);
  const run = benchmark(track, {...params, starts:[600,1600,2800]});
  const control = run.variants.control;
  assert.equal(control.towardStarts.tp, 3);
  assert.equal(control.observedStarts.tp, 2);
  assert.equal(control.disengagements.tp, 1);
  assert.equal(control.disengagements.fp, 1);
  assert.equal(control.disengagements.fn, 1);
  assert.equal(control.disengagements.maeMs, 50);
  assert.equal(control.disengagements.f1, .5);
  assert.equal(control.coverage, 3600/4600);
  const other = benchmark(track, {...params, departures:[2200,3400]});
  assert.match(other.onsetReference, /Timing check/);
  assert.equal(other.variants.control.disengagements.tp, 2);
  assert.equal(other.variants.control.towardStarts.total, 3);
  assert.equal(JSON.stringify(track), before);
});

test("all variants withhold camera margins once, from both lists and scorable duration", () => {
  const report = benchmark(fixture(), {...params, cameraIntervals:[[1800,1975],[2000,2100]],
    departures:[2200,3400]});
  assert.ok(report.variants.calibrated);
  assert.equal(report.scoredMs, 4100);
  for (const arm of Object.values(report.variants)) {
    const score = arm.disengagements;
    assert.equal(score.total, 2);
    assert.equal(score.scored, 1);
    assert.equal(score.referenceCount, 1);
    assert.equal(score.tp, 1);
    assert.equal(arm.observableMs, 3100);
    assert.equal(arm.coverage, 3100/4100);
  }
});

test("mismatched, truncated and fully masked data are rejected", () => {
  assert.throws(() => benchmark(fixture(), {...params, durationMs:3000}), /timestamps/);
  assert.throws(() => benchmark(fixture(), {...params, toleranceMs:-1}), /tolerance/);
  assert.throws(() => benchmark(fixture(), {...params, cameraIntervals:[[100,4500]]}), /No time/);
  const track = fixture();
  track.observations[2].timestamp_ms++;
  assert.throws(() => benchmark(track, params), /timestamps/);
});

test("calibration margins clip at both boundaries and include points exactly at tolerance", () => {
  const {keep, overlap, scoredMs} = exclusionMask([[4650,4800],[0,100]], 5000, 400);
  assert.equal(scoredMs, 3750);
  assert.equal(overlap(450,4400), 200);
  assert.equal(keep(500), false);
  assert.equal(keep(501), true);
  assert.equal(keep(4249), true);
  assert.equal(keep(4250), false);
});
