import assert from "node:assert/strict";
import {test} from "node:test";
import {compareIntervals, parseIntervals} from "../web/intervals.mjs";

const event = (startMs, endMs) => ({startMs, endMs});

test("paste accepts M.SS.fraction and keeps a single dot as decimal seconds",()=>{
  assert.deepEqual(parseIntervals("1.12-1.15, 1.12.5-1.13.04",80000),
    [[1120,1150],[72500,73040]]);
  for (const bad of ["1.60.2","1.2.3","1.12.","1.12.5555"]) {
    assert.throws(()=>parseIntervals(bad+"-180",180000));
  }
});

test("default 500 ms interval tolerance keeps one-to-one matches and requires overlap",()=>{
  const result=compareIntervals([event(600,1400)],[[100,900],[1100,1900]]);
  assert.equal(result.toleranceMs,500);
  assert.deepEqual([result.tp,result.fp,result.fn],[1,0,1]);
  assert.equal(compareIntervals([event(0,250)],[[250,500]]).tp,0);
});

test("reference intervals use the existing seconds and mm:ss grammar", () => {
  assert.deepEqual(parseIntervals("\uFEFF1:00.25 – 1:02\r\n1.2-3.010, 3.010-5", 62000),
    [[1200,3010], [3010,5000], [60250,62000]]);
  for (const text of ["", " ", ",", "1", "1-2-3", "1-1", "2-1", "1-2 1.5-3", "1-4", "1-2.3456"]) {
    assert.throws(() => parseIntervals(text, 3000), e => !/camera/i.test(e.message));
  }
});

test("signed start and observed end errors, interval overlap and means use matches only", () => {
  const events = [event(1400,1600), event(100,600), event(800,1100)];
  const pairs = [[700,1200], [200,500], [2000,2300]];
  const original = JSON.stringify({events, pairs});
  const score = compareIntervals(events, pairs, 100);
  assert.equal(JSON.stringify({events, pairs}), original);
  assert.deepEqual(score.rows, [
    {status:"Matched", expectedMs:200, expectedEndMs:500, detectedMs:100, detectedEndMs:600,
      errorMs:-100, endErrorMs:100, iou:3/5},
    {status:"Matched", expectedMs:700, expectedEndMs:1200, detectedMs:800, detectedEndMs:1100,
      errorMs:100, endErrorMs:-100, iou:3/5},
    {status:"Extra", detectedMs:1400, detectedEndMs:1600},
    {status:"Missed", expectedMs:2000, expectedEndMs:2300},
  ]);
  assert.deepEqual([score.tp,score.fp,score.fn], [2,1,1]);
  assert.deepEqual([score.precision,score.recall,score.f1], [2/3,2/3,2/3]);
  assert.deepEqual([score.maeMs,score.endMaeMs,score.meanIou], [100,100,3/5]);
});

test("both boundaries must pass and touching intervals are disjoint", () => {
  for (const detection of [event(399,900), event(500,1001), event(400,500), event(900,1200)]) {
    const tolerance = detection.startMs === 400 || detection.startMs === 900 ? 1000 : 100;
    const s = compareIntervals([detection], [[500,900]], tolerance);
    assert.deepEqual([s.tp,s.fp,s.fn,s.maeMs,s.endMaeMs,s.meanIou], [0,1,1,null,null,null]);
  }
  assert.equal(compareIntervals([event(0,300)], [[0,300]], 0).meanIou, 1);
});

test("ordered assignment maximizes hits before minimizing the sum of both errors", () => {
  const first = event(0,100), second = event(100,1400);
  const both = compareIntervals([first,second], [[0,1000],[1100,1800]], 1000);
  assert.equal(both.tp, 2);
  const choice = compareIntervals([first,second], [[0,1000]], 1000);
  assert.equal(choice.tp, 1);
  assert.equal(choice.fp, 1);
  assert.equal(choice.rows.find(r => r.status === "Matched").detectedMs, 100);
  const single = compareIntervals([second], [[0,1000],[1100,1800]], 1000);
  assert.equal(single.tp, 1);
  assert.equal(single.fn, 1);
});

test("entire intervals intersecting padded calibration windows are removed from each list", () => {
  const windows = [[500,600],[650,700]];
  const s = compareIntervals([event(0,400), event(410,480), event(680,795), event(800,1000)],
    [[0,400],[400,800],[800,1000]], 100, windows, 1000);
  assert.deepEqual([s.tp,s.fp,s.fn,s.excludedEvents,s.excludedReferences], [2,0,0,2,1]);
  const empty = compareIntervals([event(0,1000)], [[0,1000]], 0, windows, 1000);
  assert.deepEqual(empty.rows, []);
  assert.deepEqual([empty.precision,empty.recall,empty.f1], [null,null,null]);
});
