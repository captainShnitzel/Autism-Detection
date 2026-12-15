import {test} from "node:test";
import assert from "node:assert/strict";
import {detectGaze} from "../web/gaze.mjs";
import {summarize} from "../web/metrics.mjs";

function sequence(gap, endYaw = 40) {
  const samples = [];
  const obs = [];
  for (let t = 0; t < 1200 + gap; t += 50) {
    const lost = t >= 600 && t < 600 + gap;
    samples.push(lost ? [t] : [t, t < 600 ? 0 : endYaw, 0]);
    obs.push({timestamp_ms:t, head:{source:"face_mesh", yaw_deg:0, pitch_deg:0},
      eyes: lost ? null : {eyes_used:2}, passes:"both", reason:lost ? "eyes_unusable" : "binocular",
      right:{opening:lost ? 0.05 : 0.35, status:lost ? "narrow" : "ok"},
      left:{opening:lost ? 0.05 : 0.35, status:lost ? "narrow" : "ok"}});
  }
  return {obs, run:(recover=false) => detectGaze(samples, 1200+gap, "camera", obs, true, recover)};
}

test("recovered departure is optional and never adds missing gaze time", () => {
  const f = sequence(300);
  const strict = f.run();
  const expanded = f.run(true);
  assert.equal(strict.events.length, 0);
  assert.deepEqual(strict.recovered, [{startMs:600,endMs:900}]);
  assert.equal(expanded.events[0].startMs, 900);
  assert.equal(expanded.events[0].recovered, true);
  assert.equal(expanded.observableMs, strict.observableMs);
  assert.equal(summarize(expanded.intervals,0,1200).interruptions,1);
  assert.equal(summarize(expanded.intervals,0,800).interruptions,0);
});

test("a blink can split the observed time without creating a second look", () => {
  const r = sequence(250, 0).run(true);
  assert.equal(r.frames[13].reason,"blink");
  assert.equal(r.episodes,1);
  assert.equal(r.intervals.length,2);
  assert.equal(r.events.length,0);
  assert.equal(r.observableMs,1200);
});

test("unsupported gaps and possible subject jumps are marked as endpoints only", () => {
  const f = sequence(300);
  f.obs[13].reason = "subject_rejected";
  for (const fixture of [f,sequence(800),sequence(3000)]) {
    const r = fixture.run(true);
    assert.equal(r.events.length,1);
    assert.equal(r.events[0].gapEvidence,"endpoints_only");
    assert.equal(r.recovered.length,0);
    assert.equal(fixture.run(false).events.length,0);
    assert.equal(summarize(r.intervals,0,r.durationMs).gazeMs,600);
  }
});

test("one pass alone cannot reconstruct a long departure", () => {
  const f = sequence(300);
  f.obs.forEach(o => o.passes = "forward");
  assert.equal(f.run(true).events[0].gapEvidence,"endpoints_only");
  assert.equal(f.run(true).candidates.length,1);
});
