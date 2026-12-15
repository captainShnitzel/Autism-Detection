import assert from "node:assert/strict";
import {test} from "node:test";
import {parseFrameLabels, scoreFrames} from "../web/framescore.mjs";

const parse = rows => parseFrameLabels("time_ms,label\n" + rows, 500);

test("frame CSV accepts spreadsheet BOM and CRLF, then sorts integer times", () => {
  assert.deepEqual(parseFrameLabels("\uFEFFtime_ms,label\r\n499,away\r\n0,down\r\n", 500),
    [{timeMs: 0, label: "down"}, {timeMs: 499, label: "away"}]);
  assert.throws(() => parseFrameLabels("time_s,label\n0,down", 500), /header/);
  for (const rows of ["", "0,toward\n00,away", "500,away", "-1,away", ".5,down",
    "1.1,down", "1e2,away", "2,down,", "1,T", "0,", "0,down\n\n1,closed"]) {
    assert.throws(() => parse(rows));
  }
});

const result = {frames: [
  {time: 10, end: 50, kind: "toward"},
  {time: 50, end: 100, kind: "away", motion: {simulatedVector: [0, -1]}},
  {time: 100, end: 150, kind: "away"},
  {time: 200, end: 250, kind: "away", inferred: true},
  {time: 250, end: 300, kind: "uncertain"},
]};

test("split down from other away, retaining closed and unclear labels outside binary scores", () => {
  const labels = parse("10,toward\n20,down\n40,closed\n50,down\n51,uncertain\n100,down\n101,toward\n102,away");
  const {total, excluded, confusion, binary} = scoreFrames(result, labels);
  assert.deepEqual([total, excluded], [8, 0]);
  assert.deepEqual(confusion.down, {down: 1, toward: 1, away: 1, uncertain: 0});
  assert.equal(confusion.closed.toward, 1);
  assert.equal(confusion.uncertain.down, 1);
  assert.deepEqual(binary, {correct: 4, wrong: 2, unscored: 0});
});

test("half-open frame boundaries, gaps, inferred frames and calibration exclusions stay distinct", () => {
  const labels = parse("9,down\n49,toward\n99,down\n150,down\n200,away\n250,toward\n300,toward");
  const scores = scoreFrames(result, labels, ms => ms !== 99);
  assert.equal(scores.excluded, 1);
  assert.deepEqual(scores.confusion.down, {down: 0, toward: 0, away: 0, uncertain: 2});
  assert.deepEqual(scores.binary, {correct: 1, wrong: 0, unscored: 5});
});
