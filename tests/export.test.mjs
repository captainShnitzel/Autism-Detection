import test from "node:test";
import assert from "node:assert/strict";
import {reviewLabels} from "../web/overlay.mjs";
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

test("portrait and landscape MP4s share exactly the two preview labels, with no raw positions", t => {
  const {strokes, labels} = canvasStub(t);
  const frame = {time:0, end:100, motion:{headVector:[.7,.1], gazeVector:[.5,.3]},
    obs:{head:{yaw_deg:35,pitch_deg:4}}, fusedAngles:[0,33,15]};
  const review = {...result, frames:[frame], expressions:{frames:[{time:0,end:100,smile:true}]}};
  for (const size of [[576,1024],[1920,1080],[160,90]]) {
    labels.length = 0;
    const draw = overlayRenderer(size, review);
    const [ms, [x, y], extra] = draw(0);
    assert.equal(ms, 0);
    assert.ok(x>=0 && y>size[1]*.85);
    assert.equal(extra, undefined);
    assert.deepEqual(labels, reviewLabels(review, 0).map(label=>label.text));
    assert.deepEqual(labels, ["Gaze uncertain","Possible smile"]);
    assert.deepEqual(strokes, []);
  }
});

test("smile and gaze change independently at timestamps, gaps stay uncertain", () => {
  const review = {
    spans:[{startMs:0,endMs:300,kind:"toward"},{startMs:300,endMs:500,kind:"away"}],
    frames:[{time:300,end:350,inferred:true}],
    expressions:{frames:[{time:0,end:40,smile:false},{time:40,end:80,smile:true},
      {time:300,end:375,smile:true},{time:375,end:400,smile:null}]},
  };
  const at = ms => reviewLabels(review, ms).map(label=>label.kind);
  assert.deepEqual(at(39), ["toward","absent"]);
  assert.deepEqual(at(40), ["toward","smiling"]);
  assert.deepEqual(at(80), ["toward","uncertain"]);
  assert.deepEqual(at(300), ["uncertain","smiling"]);
  assert.deepEqual(at(350), ["away","smiling"]);
  assert.deepEqual(at(375), ["away","uncertain"]);
  assert.deepEqual(at(500), ["uncertain","uncertain"]);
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
  const saved = await exportMP4(request, "clip", {samples}, result, {}, () => {});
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
