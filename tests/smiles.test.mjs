import test from "node:test";
import assert from "node:assert/strict";
import {estimateSmiles} from "../web/smiles.mjs";

const span=(startMs,endMs)=>({startMs,endMs});
const active=(i,ranges)=>ranges.some(([a,b])=>a<=i && i<b);
function recording(mouth,cheeks,count=60) {
  return Array.from({length:count},(_,i)=>{
    const pull=active(i,mouth) ? .8 : .02;
    const squint=active(i,cheeks) ? .35 : .01;
    return {timestamp_ms:i*40,head:{source:"face_mesh",pitch_deg:0,yaw_deg:0},
      expression:{smileLeft:pull,smileRight:.02,cheekLeft:squint,cheekRight:squint,
        blinkLeft:.01,blinkRight:.01}};
  });
}
const detect=(rows,options)=>estimateSmiles(rows,rows.length*40,options);

test("asymmetric mouth pulls and cheek responses can be confirmed without gaze",()=>{
  const rows=recording([[5,15]],[[14,23]]);
  const r=detect(rows);
  assert.equal(r.method,"cheekSquint");
  assert.deepEqual(r.au12,[span(200,600)]);
  assert.deepEqual(r.au6,[span(560,920)]);
  // Each component passed its own duration requirement. Their 40 ms
  // intersection is real even though the actions started at different times.
  assert.deepEqual(r.smile,[{...span(560,600),lagMs:360,mouthStartMs:200,cheekStartMs:560}]);
  assert.equal(r.frames[13].smile,false);
  assert.equal(r.frames[14].smile,true);
  assert.equal(r.frames[15].smile,false);
  assert.equal(r.frames[14].mouth<.5,true);
  assert.equal(r.frames[14].mouthIntensity>.5,true);
});

test("AU12 and AU6 use independently adjustable duration and quality gates",()=>{
  const rows=recording([[5,9]],[[5,9]]);
  const r=detect(rows);
  assert.deepEqual(r.au12,[span(200,360)]);
  assert.deepEqual(r.au6,[]);
  assert.equal(r.coactivation.proportion,0);
  const changed=detect(rows,{mouthMs:200,cheekMs:150});
  assert.deepEqual(changed.au12,[]);
  assert.deepEqual(changed.au6,[span(200,360)]);
  assert.equal(changed.coactivation.proportion,null);
  const noMouth=detect(rows,{mouthQuality:.9,cheekMs:150});
  assert.equal(noMouth.mouthMs,0);
  assert.equal(noMouth.cheekMs,2400);
  assert.equal(noMouth.frames[5].smile,null);
  const noCheek=detect(rows,{cheekQuality:.9});
  assert.equal(noCheek.cheekMs,0);
  assert.equal(noCheek.mouthMs,2400);
  assert.equal(noCheek.coactivation.unknown,1);
  assert.equal(noCheek.coactivation.proportion,null);
});

test("two overlaps count once per AU12 and incomplete negatives stay unclassified",()=>{
  const rows=recording([[2,21],[25,35],[40,50]],[[4,10],[12,18]]);
  rows[45].expression.blinkLeft=.9;
  const r=detect(rows);
  assert.equal(r.smile.length,2);
  assert.equal(r.jointMs,2360);
  assert.equal(r.frames[45].smile,null);
  assert.deepEqual(r.coactivation,{withAU6:1,withoutAU6:1,unknown:1,valid:2,proportion:.5,
    events:[{...span(80,840),withAU6:true},{...span(1000,1400),withAU6:false},
      {...span(1600,2000),withAU6:null}]});
});

test("a disagreement in one channel cannot cancel support for the other",()=>{
  const rows=recording([[3,20]],[[4,18]]);
  for (let i=4;i<18;i++) {
    const row=rows[i];
    row.expression_passes={forward:{...row.expression},reverse:{...row.expression,smileLeft:0}};
  }
  const r=detect(rows);
  assert.equal(r.mouthMs,1840);
  assert.equal(r.cheekMs,2400);
  assert.equal(r.frames[10].smile,null);
  assert.deepEqual(r.au6,[span(160,720)]);
  assert.deepEqual(r.au12,[]);
});

test("a verified mouth-only crop supports AU12 without adding AU6 or smile time",()=>{
  const rows=recording([[5,20]],[]);
  for (const row of rows) {
    row.head.source="profile_retry";
    const {smileLeft,smileRight}=row.expression;
    row.expression={source:"crop_mouth",smileLeft,smileRight};
  }
  const r=detect(rows);
  assert.deepEqual(r.au12,[span(200,800)]);
  assert.deepEqual(r.au6,[]);
  assert.deepEqual(r.smile,[]);
  assert.equal(r.jointMs,0);
  assert.equal(r.frames[9].smile,null);
  assert.equal(r.coactivation.unknown,1);
  for (const row of rows) row.expression.source="unpaired";
  assert.equal(detect(rows).mouthMs,0);
});

test("flat cheek channels can use bilateral lid contours independent of the iris",()=>{
  const rows=recording([[0,20]],[]);
  for (const [i,row] of rows.entries()) {
    row.left=row.right={status:"geometry",width_px:20};
    const lower=i<12 ? .13 : .20;
    row.fitted={lids:{left:{lower,upper:-.2},right:{lower,upper:-.2}}};
  }
  const r=detect(rows);
  assert.equal(r.method,"lower-lid proxy");
  assert.deepEqual(r.au6,[span(0,480)]);
  assert.equal(r.frames[0].smile,true);
  for (const row of rows) row.fitted.lids.left.lower=.20;
  assert.deepEqual(detect(rows).au6,[]);
});

test("unavailable evidence is distinct from observed absence and cannot bridge gaps",()=>{
  const rows=recording([[0,15]],[[0,15]]);
  rows[6].expression=null;
  rows[7].head=null;
  const r=detect(rows);
  assert.equal(r.frames[6].smile,null);
  assert.equal(r.frames[7].smile,null);
  assert.equal(r.frames[15].smile,false);
  assert.equal(r.jointMs,2320);
  assert.deepEqual(r.smile.map(({startMs,endMs})=>span(startMs,endMs)),[span(0,240),span(320,600)]);
  assert.equal(detect([]).coactivation.proportion,null);
  assert.equal(detect(recording([],[])).jointMs,0);
});

test("a single strong sample cannot sustain a weak plateau or backdate it indefinitely",()=>{
  const rows=recording([[30,31]],[[21,42]]);
  for (const o of rows.slice(0,30)) o.expression.smileLeft=.52;
  assert.deepEqual(detect(rows).au12,[]);
  for (const o of rows.slice(31,40)) o.expression.smileLeft=.8;
  assert.deepEqual(detect(rows).au12,[span(600,1600)]);
});

test("a sustained cheek response may span the full clip and be present in only one pass",()=>{
  const rows=recording([[0,8]],[[0,10]],10);
  for (const row of rows) {
    const {smileLeft,smileRight,...reverse}=row.expression;
    row.expression_passes={forward:{smileLeft,smileRight},reverse};
  }
  const r=detect(rows);
  assert.deepEqual(r.au6,[span(0,400)]);
  assert.deepEqual(r.au12,[span(0,320)]);
  assert.equal(r.jointMs,400);
  assert.equal(r.frames[0].cheekQuality,.75);
});

test("a short shallow dip can sustain an existing pull but cannot bridge missing fits",()=>{
  const rows=recording([[5,35]],[[5,35]]);
  for(const row of rows.slice(14,16)) row.expression.smileLeft=.105;
  assert.deepEqual(detect(rows).au12,[span(200,1400)]);
  for(const row of rows.slice(16,20)) row.expression.smileLeft=.105;
  const r=detect(rows);
  assert.equal(r.au12.length,2);
  assert.ok(r.au12[0].endMs<=640);
  rows[14].expression=null;
  assert.equal(detect(rows).au12[0].endMs,560);
});

test("only a joint sustained rise is reviewable and confirmed smiles are excluded",()=>{
  const rows=recording([],[[20,29]]);
  assert.deepEqual(detect(rows).smileReview,[]);
  for(const row of rows.slice(20,29)) row.expression.smileLeft=.60;
  const r=detect(rows);
  assert.deepEqual(r.smileReview,[span(800,1160)]);
  assert.deepEqual(r.smile,[]);
  assert.deepEqual(r.au12,[]);
  assert.equal(r.frames[21].reviewSmile,true);
  for(const row of rows.slice(20,29)) row.expression.blinkRight=.8;
  assert.deepEqual(detect(rows).smileReview,[]);
  const strong=detect(recording([[20,29]],[[20,29]]));
  assert.equal(strong.smile.length,1);
  assert.deepEqual(strong.smileReview,[]);
});
