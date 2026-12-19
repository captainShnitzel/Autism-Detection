import test from "node:test";
import assert from "node:assert/strict";
import {profileAt} from "../web/charts.mjs";
import {reviewLabels} from "../web/overlay.mjs";

test("side-view camera labels cannot imply caregiver attention",()=>{
  const result={cameraInSideView:true,spans:[
    {startMs:0,endMs:100,kind:"away"},{startMs:100,endMs:200,kind:"toward"}]};
  assert.equal(reviewLabels(result,20)[0].text,"Away from camera");
  assert.equal(reviewLabels(result,100)[0].text,"Toward camera");
  assert.equal(reviewLabels(result,250)[0].text,"Gaze uncertain");
});

test("profile overlay shows only time-bounded observations",()=>{
  const rows=[[100,190,[[.25,.3]]],[300,500,[[.4,.5]]]];
  assert.equal(profileAt(undefined,120),null);
  assert.equal(profileAt(rows,99),null);
  assert.deepEqual(profileAt(rows,100),rows[0][2]);
  assert.equal(profileAt(rows,190),null);
  assert.equal(profileAt(rows,275),null);
  assert.deepEqual(profileAt(rows,410),rows[1][2]);
  assert.equal(profileAt(rows,435),null);
});
