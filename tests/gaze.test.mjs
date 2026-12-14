import {strict as assert} from "node:assert";
import {test} from "node:test";
import {detectGaze} from "../web/gaze.mjs";
import {summarize} from "../web/metrics.mjs";

function track(...runs) {
  let timestamp = 0;
  const samples = [];
  for (const [length, yaw] of runs) {
    for (let elapsed = 0; elapsed < length; elapsed += 50) {
      samples.push(yaw === null ? [timestamp] : [timestamp, yaw, 0]);
      timestamp += 50;
    }
  }
  return {samples, duration: timestamp};
}

test("sustained engagement-to-away changes are marked at their first frame", () => {
  const {samples, duration} = track([1000, 0], [500, 35], [500, 0]);
  const result = detectGaze(samples, duration);
  assert.deepEqual(result.events, [{startMs: 1000, endMs: 1500}]);
  assert.equal(summarize(result.intervals, 0, duration).interruptions, 1);
  assert.equal(summarize(result.intervals, 0, duration).starts, 1);
});

test("a transient shift and an uncertain gap do not create disengagements", () => {
  const {samples, duration} = track([500, 0], [50, 35], [350, 0], [300, null], [700, 35]);
  const result = detectGaze(samples, duration);
  assert.deepEqual(result.events, []);
  assert.equal(result.observableMs, 1600);
  assert.equal(result.intervals[0].endReason, "unobservable");
});

test("starts the recording away and only counts a later observed departure", () => {
  const {samples, duration} = track([500, 35], [500, 0], [500, 35]);
  const result = detectGaze(samples, duration);
  assert.deepEqual(result.events, [{startMs: 1000, endMs: 1500}]);
  assert.equal(result.intervals[0].startObserved, true);
});

test("a late disengagement is included in the full clip and uses the selected reference", () => {
  const {samples, duration} = track([61000, -25], [1000, 10]);
  const result = detectGaze(samples, duration, "left");
  assert.deepEqual(result.events, [{startMs: 61000, endMs: 62000}]);
  assert.equal(result.observableMs, duration);
});

test("a long timestamp jump produces an uncertain span", () => {
  const {samples} = track([500, 0]);
  const afterGap = track([700, 35]).samples.map(([time, ...angles]) => [time + 1500, ...angles]);
  const result = detectGaze([...samples, ...afterGap], 2200);
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.spans[1], {startMs: 700, endMs: 1500, kind: "uncertain"});
});

test("two eyes near camera support a borderline look, yaw alone does not", () => {
  const {samples, duration} = track([500, 19], [400, 40]);
  const obs = samples.map(([timestamp_ms]) => ({timestamp_ms, eyes: {eyes_used: 2}}));
  assert.equal(detectGaze(samples, duration, "camera", obs).events[0].startMs, 500);
  assert.equal(detectGaze(samples, duration).events.length, 0);
});

test("a brief gap preserves the departure and excludes missing time", () => {
  const {samples, duration} = track([500, 0], [100, null], [400, 35]);
  const result = detectGaze(samples, duration);
  assert.deepEqual(result.events, [{startMs: 600, endMs: 1000, gapMs: 100}]);
  assert.equal(result.observableMs, 900);
  assert.equal(summarize(result.intervals, 0, 550).interruptions, 0);
  assert.equal(summarize(result.intervals, 0, duration).interruptions, 1);
  assert.equal(summarize(result.intervals, 0, duration).gazeMs, 500);
});

test("matching profiles survive a lost frame, conflicting turns do not", () => {
  const {samples, duration} = track([400, 0], [350, null]);
  function score(yaws) {
    const obs = samples.map(([timestamp_ms], i) => ({
      timestamp_ms, head: yaws[i - 8] ? {source: "profile_retry", yaw_deg: yaws[i - 8]} : null,
    }));
    return detectGaze(samples, duration, "camera", obs).events.length;
  }
  assert.equal(score([65, 65, 65, null, 63, 63, 63]), 1);
  assert.equal(score([65, 65, 65, null, -63, -63, -63]), 0);
  assert.equal(score([65, null, null, null, null, null, 65]), 0);
});
