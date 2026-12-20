import {test} from "node:test";
import assert from "node:assert/strict";
import {SmileAnalysis, smileInput} from "../web/parallel.mjs";
import {estimateSmiles} from "../web/smiles.mjs";
import {clinicalReview, clinicalSummaryCsv, eventCsv, expressionCsv} from "../web/clinical.mjs";

function track() {
  const observations = Array.from({length:40}, (_,i) => {
    const mouth = i < 20 ? .8 : .02;
    const cheek = i >= 10 && i < 24 ? .6 : .02;
    return {timestamp_ms:i*50, head:{source:"face_mesh",yaw_deg:0,pitch_deg:0},
      expression:{smileLeft:mouth, smileRight:mouth, cheekLeft:cheek, cheekRight:cheek,
        blinkLeft:0, blinkRight:0}, gaze:[20,30], fitted:{lids:{},gaze:[4,6]}};
  });
  return {observations};
}

test("worker gets only expression inputs, is reused and cannot publish an old clip", async t => {
  const workers = [];
  const old = globalThis.Worker;
  t.after(() => old ? globalThis.Worker=old : delete globalThis.Worker);
  globalThis.Worker = class {
    constructor() { workers.push(this); }
    postMessage(message) { this.message = message; }
    terminate() { this.closed = true; }
    finish() { this.onmessage({data:estimateSmiles(this.message.observations,this.message.durationMs)}); }
  };
  const run = new SmileAnalysis(), clip = track();
  const first = run.start(clip,2000);
  assert.equal(run.start(clip,2000), first);
  const another = track();
  const second = run.start(another,2000);
  assert.equal(workers.length,2);
  assert.equal(workers[0].closed, true);
  workers[0].finish();
  assert.equal(await first,null);
  assert.equal(run.result,null);
  const obs = workers[1].message.observations[0];
  assert.deepEqual(obs,smileInput(another.observations[0]));
  assert.equal(obs.gaze,undefined);
  assert.equal(obs.fitted.gaze,undefined);
  workers[1].finish();
  const output = await second;
  assert.equal(output.mode,"parallel worker");
  assert.equal(output.smile.length,1);
  assert.equal(run.start(another,2000),second);
  assert.equal(workers[1].closed,true);
  run.clear();
  assert.equal(run.result,null);
});

test("worker unavailable uses identical local estimates and a distinct status", async t => {
  const old = globalThis.Worker;
  t.after(() => old ? globalThis.Worker=old : delete globalThis.Worker);
  globalThis.Worker = class {constructor() {throw Error("Unavailable");}};
  const clip=track(), run=new SmileAnalysis();
  const {mode,...result}=await run.start(clip,2000);
  assert.equal(mode,"local fallback");
  assert.deepEqual(result,estimateSmiles(clip.observations,2000));
});

test("summary, detailed events, frames and player use the same track and separate denominators", () => {
  const clip=track();
  clip.observations[2].expression.blinkLeft=.9;
  const expressions=estimateSmiles(clip.observations,2000);
  const review=clinicalReview(clip,{durationMs:2000,intervals:[],observableMs:0,expressions});
  assert.equal(review.expressions,expressions);
  assert.equal(review.summary.gaze.returnsPerMinute,null);
  assert.equal(review.summary.au12.perMinute,30);
  assert.equal(review.summary.au6.perMinute,60000/1950);
  assert.equal(review.summary.combinedMs,500);
  assert.equal(review.summary.smileMs,1000);
  const asObject=([head,rows])=>rows.map(row=>{
    assert.equal(row.length,head.length);
    return Object.fromEntries(head.map((k,i)=>[k,row[i]]));
  });
  const [summary]=asObject(clinicalSummaryCsv(review,"camera","test"));
  assert.equal(summary.valid_gaze_ms,0);
  assert.equal(summary.gaze_returns,null);
  assert.equal(summary.coactivation_proportion,1);
  assert.equal(summary.joint_valid_ms,1950);
  assert.equal(summary.mouth_only_ms,450);
  assert.equal(summary.possible_smile_ms,500);
  assert.equal(summary.overall_smile_ms,1000);
  const events=asObject(eventCsv(review,{},"camera"));
  assert.equal(events.find(r=>r.measure==="au12").au12_with_au6,true);
  const frames=asObject(expressionCsv(clip,review));
  assert.equal(frames[2].combined_candidate,null);
  assert.equal(frames[2].overall_smile,true);
  assert.equal(frames[2].display_state,"Lip-corner smile");
  assert.equal(frames.filter(f=>f.display_state==="Lip-corner smile").length,10);
  assert.equal(frames.filter(f=>f.display_state==="Combined smile").length,10);
  assert.equal(frames[21].display_state,"No smile detected");
  assert.equal(frames.filter(f=>f.combined_candidate).length,10);
});
