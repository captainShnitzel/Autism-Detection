import test from "node:test";
import assert from "node:assert/strict";
import {trackEngagement} from "../web/engagement.mjs";
import {clipSummary, reviewLabels} from "../web/overlay.mjs";
import {paintReviewLanes, reviewColors, reviewTimeAtPointer} from "../web/charts.mjs";

function review(allowRecovery = true) {
  const spans = [
    {kind:"away",startMs:0,endMs:200},
    {kind:"toward",startMs:200,endMs:600},
    {kind:"uncertain",startMs:600,endMs:900},
    {kind:"away",startMs:900,endMs:1200},
    {kind:"toward",startMs:1200,endMs:1500},
    {kind:"away",startMs:1500,endMs:2000},
  ];
  return {
    ...trackEngagement(spans, new Map(), 150, allowRecovery),
    spans, durationMs:2000, observableMs:1650, frames:[{time:1600,end:1650,inferred:true}],
    expressions:{
      frames:[{time:0,end:200,smile:true},{time:200,end:400,smile:true},
        {time:400,end:550,smile:null},{time:550,end:2000,smile:false}],
      jointMs:1850, smile:[{startMs:0,endMs:400}],
    },
  };
}

function paint(result, width = 1000) {
  const bands = [], tips = [];
  const ctx = {
    fillRect(...rect) { bands.push([this.fillStyle,...rect]); },
    beginPath() {}, moveTo() {}, lineTo(x,y) { this.point = [x,y]; },
    fill() { tips.push([this.fillStyle,...this.point]); },
  };
  paintReviewLanes(ctx, result, width, 45);
  return {bands,tips};
}

test("disengagement triangles match the counted away onsets under each gap policy", () => {
  const color = reviewColors.disengagement;
  const all = review(), strict = review(false);
  assert.deepEqual(paint(all).tips, [[color,450,10],[color,750,10]]);
  assert.deepEqual(paint(strict).tips, [[color,750,10]]);
  assert.deepEqual(paint(all, 400).tips, [[color,180,10],[color,300,10]]);
  assert.equal(clipSummary(strict).find(([key])=>key==="disengagement")[2],"1");
  assert.equal(strict.candidates.length,1);
});

test("both timelines distinguish inferred gaze, unscored smile time and negative smile time", () => {
  const {bands} = paint(review());
  assert.deepEqual(bands.slice(-3), [
    [reviewColors.uncertain,800,10,25,15],
    [reviewColors.smiling,0,30,200,15],
    [reviewColors.absent,275,30,725,15],
  ]);
  assert.deepEqual(bands[1], [reviewColors.uncertain,0,30,1000,15]);
});

test("a triangle seeks to the exact departure while either band seeks freely", () => {
  const bounds = {top:100,left:20,width:1000,height:45};
  const at = (x,y) => reviewTimeAtPointer(review(), bounds, 20+x, 100+y);
  assert.equal(at(453,4),900);
  assert.equal(at(453,15),906);
  assert.equal(at(453,35),906);
  assert.equal(at(700,4),1400);
  assert.equal(at(-1,16),0);
  assert.equal(at(1002,16),2000);
});

test("clip summary keeps inclusive smiles and combined smiles separate", () => {
  const result = review();
  assert.deepEqual(clipSummary(result).map(row=>row[2]), ["00:02.000","0.7 s","2","2","1 · 0.4 s","0.0 s","1 · 0.4 s"]);
  result.expressions.smile = [];
  assert.equal(clipSummary(result).at(-1)[2], "0 · 0.0 s");
  result.observableMs = result.expressions.jointMs = 0;
  assert.deepEqual(clipSummary(result).slice(1).map(row=>row[2]), ["—","—","—","—","—","—"]);
});

test("mouth activity, overlap and uncertainty stay distinct in labels, both timelines and totals", () => {
  const result = review();
  result.expressions = {
    frames:[
      {time:0,end:150,au12:true,au6:false,smile:false},
      {time:150,end:400,au12:true,au6:false,smile:false},
      {time:400,end:900,au12:true,au6:true,smile:true},
      {time:900,end:1000,au12:true,au6:false,smile:null},
      {time:1000,end:1400,au12:true,au6:false,smile:false},
      {time:1400,end:1600,au12:false,au6:true,smile:false},
      {time:1600,end:1800,au12:false,au6:false,smile:false},
    ],
    mouthMs:1800, au12:[{startMs:0,endMs:1400}], jointMs:1700, smile:[{startMs:400,endMs:900}],
  };
  const at = ms => reviewLabels(result, ms)[1].text;
  assert.deepEqual([399,400,899,900,1000,1400,1600,1800].map(at), [
    "Lip-corner smile","Combined smile","Combined smile","Lip-corner smile",
    "Lip-corner smile","No smile detected","No smile detected","Smile uncertain",
  ]);
  assert.deepEqual(paint(result).bands.slice(-4), [
    [reviewColors.mouth,0,30,200,15], [reviewColors.smiling,200,30,250,15],
    [reviewColors.mouth,450,30,250,15], [reviewColors.absent,700,30,200,15],
  ]);
  assert.deepEqual(clipSummary(result).slice(-3).map(row=>row[2]), ["1 · 1.4 s","0.8 s","1 · 0.5 s"]);
});
