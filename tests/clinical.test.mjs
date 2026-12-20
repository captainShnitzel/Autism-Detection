import test from "node:test";
import assert from "node:assert/strict";
import {estimateSmiles,overlapActions} from "../web/smiles.mjs";
import {scoreMeasure,scoreReview,eventCsv,expressionCsv,clinicalReview,clinicalSummaryCsv} from "../web/clinical.mjs";
const span=(startMs,endMs)=>({startMs,endMs});
function clip(mouth=true,lift=true,cheeks=false) {
  return Array.from({length:50},(_,i)=>{
    const active=i>=10 && i<26;
    const mouthScore=mouth && i>=5 && i<20 ? .6 : .04;
    const cheekScore=cheeks && active ? .5 : 0;
    const eye={opening:lift && active ? .3 : .4, vertical:0,iris_y:0,status:"ok",width_px:20};
    return {timestamp_ms:i*40,head:{source:"face_mesh",yaw_deg:0,pitch_deg:0},
      left:eye,right:eye,expression:{smileLeft:mouthScore,smileRight:mouthScore,
        cheekLeft:cheekScore,cheekRight:cheekScore,blinkLeft:.01,blinkRight:.03,source:"both"}};
  });
}
test("signed overlap lag and duration use both signals, independently of gaze",()=>{
  const r=estimateSmiles(clip(),2000);
  assert.equal(r.method,"lower-lid proxy");
  assert.deepEqual(r.au12,[span(200,800)]);
  assert.deepEqual(r.au6,[span(400,1040)]);
  assert.deepEqual(r.smile,[{...span(400,800),lagMs:200,mouthStartMs:200,cheekStartMs:400}]);
  assert.deepEqual(overlapActions([span(0,100)],[span(100,200)]),[]);
  assert.equal(overlapActions([span(200,250)],[span(50,240)])[0].lagMs,-150);
});
test("neither channel alone counts as a combined smile",()=>{
  assert.deepEqual(estimateSmiles(clip(true,false),2000).smile,[]);
  assert.deepEqual(estimateSmiles(clip(false,true),2000).smile,[]);
  const varied=estimateSmiles(clip(true,false,true),2000);
  assert.equal(varied.method,"cheekSquint");
  assert.equal(varied.smile.length,1);
});
test("blinks, gaps, conflicts and large pass disagreements do not create smiles",()=>{
  const obs=clip();
  for (let i=10;i<20;i++) {
    if (i<12) obs[i].expression.blinkLeft=.8;
    else if (i<15) obs[i].expression=null;
    else if (i<18) obs[i].passes="head_conflict";
    else obs[i].expression_passes={forward:{smileLeft:.95},reverse:{smileLeft:.01}};
  }
  const r=estimateSmiles(obs,2000);
  assert.deepEqual(r.smile,[]);
  assert.equal(r.frames[10].lift,null);
  assert.equal(r.frames[19].mouth,null);
  assert.equal(r.jointMs,1600);
  assert.deepEqual(estimateSmiles(clip().slice(0,20),800).smile,[]);
});
test("a timestamp discontinuity cannot supply unobserved duration",()=>{
  const obs=clip();
  obs.slice(12).forEach(f=>f.timestamp_ms+=1000);
  const r=estimateSmiles(obs,3000);
  assert.ok(r.au12.every(s=>s.endMs<=540 || s.startMs>=1480));
  assert.ok(r.jointMs<2100);
});
test("explicit absence, blank, single timestamp and right-censored duration are distinct",()=>{
  const actual=[span(0,500),span(750,950)];
  assert.equal(scoreMeasure(actual,null,1000),null);
  assert.equal(scoreMeasure(actual,[],1000).matches.fp,2);
  const p=scoreMeasure([{...span(0,100),peakMs:50}],[[.06,null]],1000);
  assert.equal(p.points[0].nearestMs,50);
  assert.equal(p.referenceMs,undefined);
  const r=scoreMeasure(actual,[[0,.4],[.6,null]],1000);
  assert.equal(r.stop,600);
  assert.equal(r.iou,.8);
  assert.equal(r.predictedMs,500);
  assert.equal(r.matches.tp,1);
  assert.throws(()=>scoreMeasure(actual,[[0,2]],1000));
});
test("a missed positive second remains in the denominator, even during a dropout",()=>{
  const r=scoreMeasure([span(0,500),span(400,1000)],[[0,2]],2000);
  assert.equal(r.iou,.5);
  assert.equal(r.matches.tp,0);
});
test("clinical intervals accept either boundary up to 500 ms without padding the estimates",()=>{
  const ref=[[1,3]], duration=4000, actual=[span(500,3500)];
  const score=scoreMeasure(actual,ref,duration);
  assert.equal(score.matches.toleranceMs,500);
  assert.equal(score.matches.tp,1);
  assert.equal(score.predictedMs,3000);
  assert.equal(score.referenceMs,2000);
  assert.equal(score.sharedMs,2000);
  assert.equal(score.iou,2/3);
  assert.equal(scoreMeasure([span(1500,2500)],ref,duration).matches.tp,1);
  for (const bad of [span(499,3000),span(1000,3501),span(1501,3000),span(1000,2499)]) {
    assert.equal(scoreMeasure([bad],ref,duration).matches.tp,0);
  }
  assert.equal(scoreMeasure([span(100,500)],[[.5,.9]],duration).matches.tp,0);
  const strict=scoreMeasure(actual,ref,duration,250);
  assert.equal(strict.matches.tp,0);
  assert.equal(strict.iou,score.iou);
  assert.deepEqual(actual,[span(500,3500)]);
});
test("workbook scoring uses the same tolerance for every measured interval",()=>{
  const keys=["gaze","smile","au12","au6","synchrony","reach","gesture"];
  const map=make=>Object.fromEntries(keys.map(k=>[k,make()]));
  const review={durationMs:3000,events:map(()=>[span(600,1700)]),coverage:map(()=>3000)};
  const scores=scoreReview(review,map(()=>[[1,2]]));
  for(const key of keys) {
    assert.equal(scores[key].matches.toleranceMs,500);
    assert.equal(scores[key].matches.tp,1);
  }
});
test("labels cannot alter estimates or turn AU overlap into an overall smile annotation",()=>{
  const track={observations:clip()};
  const rr=clinicalReview(track,{durationMs:2000,intervals:[span(200,800)],observableMs:1900});
  const prior=JSON.stringify(rr);
  const refs={au12:[[0,.8]],au6:[[.5,.9]],gaze:[[.2,.8]]};
  const scores=scoreReview(rr,refs);
  assert.equal(scores.gaze.iou,1);
  assert.equal(scores.smile,null);
  assert.equal(scoreReview(rr,refs,true).gaze,undefined);
  assert.equal(JSON.stringify(rr),prior);
  for(const [header,rows] of [eventCsv(rr,scores,"camera"),expressionCsv(track,rr)])
    assert.ok(rows.length && rows.every(row=>row.length===header.length));
});
test("manual movement points stay visible while an unrun detector has no score",()=>{
  const r=clinicalReview({observations:clip()},{durationMs:2000,intervals:[],observableMs:0});
  const s=scoreReview(r,{reach:[[.2,null]],gesture:[]});
  assert.equal(s.reach.labels[0].endMs,null);
  assert.equal(s.reach.unscored,true);
  assert.equal(s.gesture.matches,undefined);
});

test("clinical point labels match peaks once, including the 500 ms boundary",()=>{
  const events=[{...span(300,1300),peakMs:1000}];
  const {pointMatches:m}=scoreMeasure(events,[[.5,null],[1.25,null]],2000);
  assert.deepEqual([m.tp,m.fp,m.fn,m.maeMs],[1,0,1,250]);
  assert.equal(scoreMeasure(events,[[.5,null]],2000).pointMatches.tp,1);
  assert.equal(scoreMeasure(events,[[.499,null]],2000).pointMatches.tp,0);
});

test("video summary and CSV count events once and distinguish zero from unscored",()=>{
  const reach={...span(100,500),peakMs:400,towardCaregiver:true};
  const rr=clinicalReview({observations:clip()},{durationMs:2000,intervals:[],observableMs:0},
    {trackedMs:1000,caregiverMs:800,gestureMs:0,gesture:[],
      reach:[reach,span(1200,1500)],caregiverReach:[reach]});
  const {smile,smileReview,reach:n,caregiverReach,gesture}=rr.summary.counts;
  assert.deepEqual([smile,smileReview,n,caregiverReach,gesture],[1,0,2,1,null]);
  const [header,[row]]=clinicalSummaryCsv(rr,"camera","test");
  assert.equal(header.length,row.length);
  assert.deepEqual(row.slice(-11),[1,0,2,1,null,1000,800,0,1,600,2000]);
  const [fields,events]=eventCsv(rr,{},"camera");
  assert.equal(events.find(e=>e[0]==="reach")[fields.indexOf("toward_caregiver")],true);
});
