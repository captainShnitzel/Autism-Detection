import test from "node:test";
import assert from "node:assert/strict";
import {detectGaze} from "../web/gaze.mjs";
import {gazeSummary} from "../web/gaze-summary.mjs";

function review(...runs) {
  let time = 0;
  const samples = [];
  for (const [duration, yaw] of runs) {
    const end = time + duration;
    for (; time < end; time += 50) samples.push(yaw == null ? [time] : [time, yaw, 0]);
  }
  return gazeSummary(detectGaze(samples, time));
}

test("opening and resumed looks add duration, only a confirmed return adds a count", () => {
  const result = review([500, 0], [100, null], [500, 0], [1000, 40], [1000, 0]);
  assert.deepEqual(result, {
    returns: 1, returnsPerMinute: 20, towardMs: 2000, towardSecondsPerMinute: 40, validMs: 3000,
  });
});

test("both directions must persist and a long tracking gap loses the transition", () => {
  assert.equal(review([500, 0], [100, 40], [500, 0]).returns, 0);
  assert.equal(review([500, 40], [100, 0], [500, 40]).returns, 0);
  assert.equal(review([500, 40], [500, null], [500, 0]).returns, 0);
  assert.equal(review([500, 40], [100, null], [500, 0]).returns, 1);
});

test("missing gaze has no rate, while observed absence has a zero rate", () => {
  assert.deepEqual(review([1000, null]), {
    returns: 0, returnsPerMinute: null, towardMs: 0, towardSecondsPerMinute: null, validMs: 0,
  });
  assert.deepEqual(review([1000, 40]), {
    returns: 0, returnsPerMinute: 0, towardMs: 0, towardSecondsPerMinute: 0, validMs: 1000,
  });
});
