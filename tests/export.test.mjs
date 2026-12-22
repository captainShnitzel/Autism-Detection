import test from "node:test";
import assert from "node:assert/strict";
import {clipSummary, reviewLabels} from "../web/overlay.mjs";
import {exportMP4, overlayRenderer} from "../web/export.mjs";

const samples = Array.from({length: 19}, (_, i) => [i * 35]);
const result = {durationMs:700, observableMs:0, intervals:[], events:[], frames:[],
  spans:[{kind:"uncertain", startMs:0, endMs:700}], expressions:{frames:[], jointMs:0, smile:[]}};

function canvasStub(t) {
  const strokes = [], labels = [], positions = [], arcs = [], images = new Map();
  const original = globalThis.document;
  t.after(() => {
    if (original === undefined) delete globalThis.document;
    else globalThis.document = original;
  });
  globalThis.document = {createElement(tag) {
    assert.equal(tag, "canvas");
    const context = new Proxy({
      stroke() { strokes.push(this.strokeStyle); },
      fillText(text, ...position) { labels.push(text); positions.push(position); },
      measureText(text) { return {width:text.length * 7}; },
      arc(x, y) { arcs.push([x, y]); },
    }, {get: (obj, key) => obj[key] ?? (() => {})});
    return {getContext: () => context, toDataURL() {
      const id = String(images.size);
      images.set(id, {w:this.width,h:this.height});
      return "data:image/png;base64," + id;
    }};
  }};
  return {strokes, labels, positions, arcs, images};
}

test("review MP4 uses separate lanes, sends changes once and clears expired captions", async t => {
  const {labels} = canvasStub(t);
  const layout={width:1920,height:1080,videoWidth:1008,videoHeight:568};
  const comparison={projectId:"a".repeat(64),language:"en",lanes:[{
    key:"smile",aiScored:true,programScored:true,
    ai:[{id:"A01",status:"Likely",startMs:0,endMs:100}],
    program:[{id:"P01",status:"Marked",startMs:200,endMs:350}],
  }]};
  const track={samples:[[0],[40],[100],[200],[350],[2300]]};
  let frames;
  const request=async (url,body)=>{
    if (body.frames) {
      frames=body.frames;
      return {saved:"review.mp4"};
    }
    assert.deepEqual(body,{comparison:comparison.projectId});
    return {layout,total:track.samples.length,token:"example",patchCache:0};
  };
  const saved=await exportMP4(request,comparison.projectId,track,{durationMs:2350},
    new AbortController().signal,()=>{}, {comparison});
  assert.equal(saved,"review.mp4");
  assert.deepEqual(frames.map(r=>r[0]),track.samples.flat());
  assert.equal(frames[1].length,2); // Only the clock changes.
  assert.equal(frames.at(-1).length,3); // Replace the old caption with two blanks.
  for (const label of ["A01","P01","AI visual review","Program","Ended · Detected","No mark"])
    assert.ok(labels.includes(label));
});

test("gaze stays above smile at fixed coordinates through all status changes", t => {
  const {positions, labels} = canvasStub(t);
  const render = overlayRenderer([576,1024], {
    ...result,
    spans:[{startMs:0,endMs:40,kind:"toward"}, {startMs:40,endMs:120,kind:"away"}],
    expressions:{...result.expressions, frames:[{time:0,end:40,smile:false},
      {time:40,end:80,au12:true,au6:false,smile:false}, {time:80,end:120,smile:true}]},
  });
  labels.length = positions.length = 0;
  const corners = [0,40,80,120].map(ms=>render(ms)[2].slice(0,2));
  for (const corner of corners) assert.deepEqual(corner, corners[0]);
  assert.deepEqual(labels, ["Gaze toward target","No smile detected","Gaze away","Lip-corner smile",
    "Gaze away","Combined smile","Gaze uncertain","Smile uncertain"]);
  assert.equal(positions[0][0], positions[1][0]);
  assert.ok(positions[0][1] < positions[1][1]);
  assert.deepEqual(positions.slice(2,4), positions.slice(0,2));
  assert.deepEqual(positions.slice(4,6), positions.slice(0,2));
  assert.deepEqual(positions.slice(6), positions.slice(0,2));
});

test("MP4 tracking is opt-in and drawn below the labels only on measured frames", t => {
  const {arcs, strokes} = canvasStub(t);
  const track = {indices:[468,473,1],samples:[[0,.4,.4,.6,.4,.5,.55],[40],[80]],
    lipIndices:[61,291],lipSamples:[[[.4,.65],[.6,.65]],[[.4,.7],null],null]};
  const review = {...result,frames:[{time:0,end:40,motion:{headVector:[.2,.1],gazeVector:[.1,.2]}}]};
  const clean = overlayRenderer([500,1000], review, track);
  const render = overlayRenderer([500,1000], review, track, {showHead:true,showGaze:true});
  assert.equal(clean(0).length, 5);
  assert.equal(arcs.length, 0);
  const withTracking = render(0);
  assert.equal(withTracking.length, 6);
  const offsets = layers => layers.map(([x,y]) => [x,y]);
  assert.deepEqual(offsets(withTracking.slice(2)), offsets(clean(0).slice(1)));
  assert.deepEqual(arcs.slice(-2), [[200,650],[300,650]]);
  assert.ok(strokes.includes("#48caff") && strokes.includes("#ff74bc"));
  assert.equal(render(40).length, 6);
  assert.deepEqual(arcs.at(-1), [200,700]);
  assert.equal(render(80).length, 5);
});

test("portrait and landscape MP4s fit the summary, labels, timeline and cursor without raw positions", t => {
  const {strokes, labels, images} = canvasStub(t);
  const frame = {time:0, end:100, motion:{headVector:[.7,.1], gazeVector:[.5,.3]},
    obs:{head:{yaw_deg:35,pitch_deg:4}}, fusedAngles:[0,33,15]};
  const review = {...result, frames:[frame], expressions:{...result.expressions,frames:[{time:0,end:100,smile:true}]}};
  for (const size of [[576,1024],[1920,1080],[160,90]]) {
    labels.length = 0;
    const draw = overlayRenderer(size, review);
    assert.ok(["Full clip","Gaze","Smile","Disengagement","All smiles","Mouth only","Combined smiles"].every(s=>labels.includes(s)));
    labels.length = 0;
    const [ms, summary, badges, strip, cursor] = draw(0);
    assert.equal(ms, 0);
    const [width,height] = size;
    for (const [x,y,id] of [summary,badges,strip,cursor]) {
      const {w,h} = images.get(id);
      assert.ok(Number.isInteger(x) && Number.isInteger(y) && x>=0 && y>=0);
      assert.ok(x+w<=width && y+h<=height);
    }
    assert.ok(summary[0]<width*.03 && summary[1]<height*.03);
    assert.ok(summary[1]+images.get(summary[2]).h < badges[1]);
    assert.ok(badges[1]+images.get(badges[2]).h < strip[1]);
    assert.ok(strip[1]>height*.83 && images.get(strip[2]).w >= width*.95);
    assert.ok(cursor[1] > strip[1] && cursor[1]+images.get(cursor[2]).h < strip[1]+images.get(strip[2]).h);
    assert.deepEqual(labels, reviewLabels(review, 0).map(label=>label.text));
    assert.deepEqual(labels, ["Gaze uncertain","Combined smile"]);
    assert.deepEqual(strokes, []);
  }
});

test("only cursor position changes on nonuniform timestamps between status changes", t => {
  const {images} = canvasStub(t);
  const render = overlayRenderer([1000,500],result);
  const first = render(0), count = images.size;
  const last = render(result.durationMs);
  for (const t of [3,37,190,483,699,1000]) {
    const row = render(t);
    assert.deepEqual(row.slice(1,4),first.slice(1,4));
    assert.deepEqual(row[4].slice(1),first[4].slice(1));
    const fraction = Math.min(1,t/result.durationMs);
    const expected = first[4][0] + (last[4][0]-first[4][0]) * fraction;
    assert.ok(Math.abs(row[4][0]-expected)<=.5);
  }
  assert.ok(last[4][0]-first[4][0] > 900);
  assert.equal(images.size,count);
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

test("arm-only MP4 patches cover the wrist and elbow and keep the timeline off a low subject",t=>{
  const {images,strokes}=canvasStub(t);
  const track={samples:[[0],[40],[80]],indices:[]};
  const armJoints={0:[[[.5,.79],[.25,.88],[.1,.98]],null],80:[null,[[.2,.81],[.25,.9],null]]};
  const render=overlayRenderer([800,500],result,track,{armJoints});
  const first=render(0), middle=render(40), last=render(80);
  assert.equal(first.length,6);
  assert.equal(middle.length,5);
  assert.equal(last.length,6);
  assert.ok(strokes.includes("#31efc2") && strokes.includes("#ffab40"));
  const [, [x,y,id],summary,labels,strip]=first;
  assert.ok(x<80 && x+images.get(id).w>400 && y<395 && y+images.get(id).h>490);
  assert.ok(strip[1]+images.get(strip[2]).h<summary[1]);
  assert.ok(summary[0]+images.get(summary[2]).w<labels[0]);
  assert.deepEqual(middle[3],strip);
  assert.deepEqual(last[4],strip);
  const clean=overlayRenderer([800,500],result,track,null)(0);
  assert.equal(clean.length,5);
  assert.ok(clean[3][1]>400);
});

test("player and clean MP4 share full-clip reach and smile counts even outside an event",t=>{
  const {labels}=canvasStub(t);
  const event={startMs:100,endMs:500}, other={startMs:530,endMs:690};
  const review={...result,limbs:{reach:[event,other],caregiverReach:[event],gesture:[],
    trackedMs:700,caregiverMs:600,gestureMs:0},expressions:{...result.expressions,
    jointMs:700,smile:[event],smileReview:[],au12:[event],au6:[event],mouthMs:700,cheekMs:700}};
  const summary=clipSummary(review);
  const value=key=>summary.find(row=>row[0]===key)[2];
  assert.equal(value("reach"),"2");
  assert.equal(value("directed"),"1");
  assert.equal(value("gesture"),"—");
  assert.equal(value("smiles"),"1 · 0.4 s");
  assert.equal(value("smiling"),"1 · 0.4 s");
  assert.equal(value("candidate"),"0");
  assert.equal(reviewLabels(review,200)[2].kind,"directed");
  assert.equal(reviewLabels(review,540)[2].kind,"reach");
  assert.equal(reviewLabels(review,690)[2].kind,"neutral");
  const render=overlayRenderer([848,478],review);
  render(0);
  for (const [,label,count] of summary) {
    assert.ok(labels.includes(label),label);
    assert.ok(labels.includes(count),count);
  }
  review.expressions.jointMs=0;
  assert.equal(clipSummary(review).find(row=>row[0]==="smiling")[2],"—");
});

test("static patches cross batches while playhead positions and marker pixels stay live", async () => {
  const {overlayDictionary} = await import("../web/export.mjs");
  const pack = overlayDictionary();
  const row = i => [i,[0,0,"tracking"+i],[1,1,"summary"],[2,2,"label"],[3,3,"strip"],[i,4,"cursor"]];
  assert.deepEqual(pack(row(0)).slice(-1)[0],[0,4,"cursor",3]);
  assert.deepEqual(pack(row(1)),[1,[0,0,"tracking1"],[1,1,0],[2,2,1],[3,3,2],[1,4,3]]);
  assert.equal(overlayDictionary()(row(0))[2][2],"summary");
});
