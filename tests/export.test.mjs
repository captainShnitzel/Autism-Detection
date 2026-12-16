import test from "node:test";
import assert from "node:assert/strict";
import {gazeBadge} from "../web/charts.mjs";
import {exportMP4, overlayRenderer} from "../web/export.mjs";

const samples = Array.from({length: 19}, (_, i) => [i * 35]);
const result = {frames: [], spans: [{kind:"uncertain", startMs:0, endMs:700}]};

function canvasStub(t) {
  const strokes = [], labels = [];
  const original = globalThis.document;
  t.after(() => {
    if (original === undefined) delete globalThis.document;
    else globalThis.document = original;
  });
  globalThis.document = {createElement(tag) {
    assert.equal(tag, "canvas");
    const context = new Proxy({
      stroke() { strokes.push(this.strokeStyle); },
      fillText(text) { labels.push(text); },
      measureText(text) { return {width: text.length * 8}; },
    }, {get: (obj, key) => obj[key] ?? (() => {})});
    return {getContext: () => context, toDataURL: () => "data:image/png;base64,YQ=="};
  }};
  return {strokes, labels};
}

test("export uses the preview vectors, labels and visibility settings on a portrait clip", t => {
  const {strokes, labels} = canvasStub(t);
  const track = {samples:[[0,.5,.4,.45,.4,.55,.4]], indices:[1,468,473], gaze:[[0,35,4]]};
  const frame = {time:0, motion:{headVector:[.7,.1], gazeVector:[.5,.3]}};
  const review = {...result, frames:[frame]};
  const draw = showHead => overlayRenderer([576,1024], track, review, {showHead,showGaze:true})(0);
  const [ms, [left, top], [, y]] = draw(true);
  assert.equal(ms, 0);
  assert.ok(left < 260 && top < 410 && y > 900);
  assert.deepEqual(strokes, ["#122034","#48caff","#122034","#ff74bc"]);
  assert.equal(labels.join(" · "), gazeBadge(result.spans[0], frame, {index:0}, track).text);
  strokes.length = 0;
  draw(false);
  assert.deepEqual(strokes, ["#122034","#ff74bc"]);
  assert.match(gazeBadge({kind:"uncertain", displayContext:"toward"}).text, /unscored/);
});

test("export batches every sample in order and waits for final confirmation", async t => {
  canvasStub(t);
  const seen = [];
  const request = async (url, data) => {
    assert.equal(url, "/api/export?id=clip");
    if (!data.token) return {token:"job", size:[640,360], total:samples.length};
    assert.equal(data.token, "job");
    assert.ok(data.frames.length <= 8);
    seen.push(...data.frames.map(([time]) => time));
    return seen.length === samples.length ? {saved:"copy.mp4"} : {received:seen.length};
  };
  const saved = await exportMP4(request, "clip", {samples}, result, {}, {}, () => {});
  assert.equal(saved, "copy.mp4");
  assert.deepEqual(seen, samples.flat());
});

test("cancelling Save As does not render and a changed track closes the encoder", async () => {
  const calls = [];
  const request = async (_, data) => {
    calls.push(data);
    return calls.length === 1 ? {cancelled:true} : {token:"job", total:100};
  };
  assert.equal(await exportMP4(request, "clip", {samples}), null);
  assert.deepEqual(calls, [{}]);
  await assert.rejects(exportMP4(request, "clip", {samples}), /Analysis changed/);
  assert.deepEqual(calls.at(-1), {token:"job", cancel:true});
});
