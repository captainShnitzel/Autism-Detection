import test from "node:test";
import assert from "node:assert/strict";
import {expressionReview,expressionState,estimateSmiles} from "../web/smiles.mjs";

test("profile evidence stays separate from measured smiles and is reversible",()=>{
  const raw=estimateSmiles(Array.from({length:10},(_,i)=>({timestamp_ms:i*50})),500);
  const x=expressionReview(raw,null,{validMs:300,candidates:[{startMs:50,endMs:350}]});
  assert.equal(x.smile.length,0);
  assert.equal(x.jointMs,0);
  assert.equal(x.reviewMs,300);
  assert.equal(expressionState(x.frames[3]),"candidate");
  assert.equal(expressionState(x.frames[7]),"uncertain");
  assert.equal(expressionState(raw.frames[3]),"uncertain");
  assert.equal(expressionReview(raw,null,null),raw);
});
test("assistance follows an established pull only with contiguous evidence",()=>{
  const face=Array.from({length:40},(_,i)=>({timestamp_ms:i*40,
    head:{source:"face_mesh",yaw_deg:0,pitch_deg:0},expression:{
      smileLeft:i<20?.9:0,smileRight:i<20?.9:0,blinkLeft:0,blinkRight:0,cheekLeft:0,cheekRight:0}}));
  const pass={mode:"camera",samples:Array.from({length:8},(_,i)=>({time:200*i,infant:[0,0,1,1],actions:{au12:.8,au6:.95}}))};
  const get=()=>estimateSmiles(face,1600);
  const raw=get(),review=expressionReview(raw,pass);
  assert.equal(raw.au12[0].endMs,800);
  assert.equal(review.au12[0].endMs,1400);
  assert.equal(review.au6.length,0);
  face[21].expression=null;
  assert.equal(expressionReview(get(),pass).au12[0].endMs,800);
  pass.samples[3].infant=null;
  assert.equal(expressionReview(raw,pass).au12[0].endMs,800);
});
