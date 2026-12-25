import {test} from "node:test";
import {strict as assert} from "node:assert";
import {readVisual, parseVisual, annotationReadiness, compareAnnotations, cellAt, reviewSheet} from "../web/annotations.mjs";

const sha="a".repeat(64);
const input=()=>({
  id:"gaze-visual-annotations",version:"1.0",videos:[{
    sha256:sha,source_frame_count:50,duration_s:2,
    reference:{gaze:null,away:null,smile:[[.1,.7]],au12:null,au6:null,reach:[[1.055,null]],gesture:[]},
    observations:[
      {id:"e1",measure:"smile",status:"Likely",positive:true,start_s:.1,end_s:.7},
      {id:"e2",measure:"reach",status:"Visible",positive:true,start_s:1.055,end_s:null},
      {id:"e3",measure:"gesture",status:"Absent",positive:false,start_s:0,end_s:2},
      {id:"e4",measure:"gesture",status:"Unclear",positive:false,start_s:.2,end_s:.9},
    ],
  }],
});
const load=d=>readVisual(d,sha,2000,50);
function sample() {
  return {durationMs:2000,events:{
    gaze:[{startMs:0,endMs:900,unobservedMs:100}],
    smile:[{startMs:1270,endMs:1550}],
    au6:[{startMs:100,endMs:570,observedStartMs:300}],
    reach:[{startMs:800,endMs:1450,peakMs:1310,gapStartMs:1100,gapEndMs:1200}],
    gesture:null,caregiverReach:[{startMs:800,endMs:1450,peakMs:1310}],
  },coverage:{gaze:1900,smile:1800,au6:1000,reach:1500,caregiverReach:1400},
  gazeSamples:[{startMs:0,endMs:400},{startMs:500,endMs:900}]};
}
const compare=()=>compareAnnotations(load(input()),sample(),[{startMs:900,endMs:1170}],"en");

test("AI import uses the content hash and checks recording length and frame count",()=>{
  const d=input();
  d.videos[0].alias="different-name.mp4";
  assert.equal(load(d).records.length,4);
  assert.throws(()=>readVisual(d,"b".repeat(64),2000,50),/match/);
  assert.throws(()=>readVisual(d,sha,2000,49),/frame/);
  assert.throws(()=>readVisual(d,sha,1800,50),/duration/);
  d.videos.push(d.videos[0]);
  assert.throws(()=>load(d),/unique/);
});

test("loading the JSON does not need decoded video, finished analysis, MP4 export or a camera target",()=>{
  const state={project:{id:sha,available:true},faceEnabled:true,phase:"running",durationMs:0};
  assert.equal(annotationReadiness({},null,true,null).load,false);
  assert.equal(annotationReadiness(state,null,false,null).load,true);
  const parsed=parseVisual(input(),sha);
  const check=()=>annotationReadiness(state,parsed,false,null);
  assert.equal(parsed.records.length,4);
  assert.equal(check().load,true);
  assert.equal(check().matched,undefined);
  assert.match(check().message,/playback/);
  state.durationMs=2010;
  assert.match(check().message,/gaze/);
  state.phase="error";
  assert.equal(check().load,true);
  assert.match(check().message,/retry/);
  state.phase="waiting";
  assert.match(check().message,/previous/);
  assert.throws(()=>parseVisual(input(),"b".repeat(64)),/match/);
  for (const field of ["source_frame_count","duration_s"]) {
    const d=input(); delete d.videos[0][field];
    assert.throws(()=>parseVisual(d,sha),/duration|frame/);
  }
});

test("only the matching finished analysis unlocks the queue, even with unscored gaze or no findings",()=>{
  const state={project:{id:sha,available:true},phase:"ready",durationMs:2010,track:{samples:Array(50)},
    result:{events:[]},trackingArms:true,trackingScene:true};
  const parsed=parseVisual(input(),sha);
  const check=(camera=true)=>annotationReadiness(state,parsed,camera,sample());
  assert.equal(parsed.coverage.gaze,false);
  assert.equal(check().load,true);
  assert.equal(check().matched,undefined);
  assert.match(check().message,/arm tracking.*scene/);
  state.trackingArms=false;
  assert.match(check().message,/scene/);
  state.trackingScene=false;
  assert.ok(check(false).chooseCamera);
  assert.equal(check(false).matched,undefined);
  assert.deepEqual(check().matched,readVisual(input(),sha,2010,50));
  assert.equal(annotationReadiness(state,parsed,true,sample(),true).matched,undefined);
  for (const profileReview of [{skipped:true},{error:"detector"}]) {
    state.run={limbs:{profileReview}};
    assert.equal(check().matched,undefined);
    assert.match(check().message,/incomplete/);
  }
  state.run=null;
  state.track.samples.pop();
  assert.match(check().message,/50.*49/);
  state.durationMs=1750;
  assert.match(check().message,/2000.*1750/);
  state.project.id="b".repeat(64);
  assert.match(check().message,/changed/);
  assert.equal(check().matched,undefined);
});

test("invalid labels never turn into a silent empty comparison",()=>{
  for (const edit of [v=>v.observations.shift(),
    v=>v.observations[0].end_s=.08,v=>v.observations[2].end_s=3,
    v=>v.observations[1].id="e1",v=>v.observations[1].start_s="1.055",
    v=>v.observations[0].status="Absent",v=>v.observations[3].measure="other",
    v=>delete v.reference.away]) {
    const d=input();
    edit(d.videos[0]);
    assert.throws(()=>load(d));
  }
});

test("keep both sources, even for a large offset and a program-only event",()=>{
  const c=compare();
  const lane=key=>c.lanes.find(l=>l.key===key);
  assert.deepEqual([lane("smile").ai[0].startMs,lane("smile").program[0].startMs],[100,1270]);
  assert.equal(lane("away").program[0].endMs,1170);
  assert.equal(lane("caregiverReach").aiScored,false);
  assert.equal(lane("gesture").aiScored,true);
  assert.equal(lane("gesture").programScored,false);
  assert.equal(cellAt([],false,220,260)[0].status,"Unscored");
  assert.equal(cellAt([],true,220,260)[0].status,"Blank");
  assert.deepEqual(cellAt(lane("gesture").ai,true,220,260).map(s=>s.status),["Absent","Unclear"]);
  assert.equal(c.records.length,10);
});

test("single instants stay points and short observations remain available to review",()=>{
  const point=compare().ai.find(e=>e.key==="reach");
  assert.equal(point.endMs,null);
  assert.equal(cellAt([point],true,1010,1055)[0].status,"Blank");
  assert.equal(cellAt([point],true,1055,1095)[0].instant,true);
  assert.equal(cellAt([point],true,1040,1080)[0].instant,true);
  assert.equal(cellAt([point],true,1080,1120)[0].recent,true);
  assert.equal(cellAt([point],true,2855,2895)[0].status,"Blank");
  const interval=[{...point,startMs:110,endMs:330}];
  assert.equal(cellAt(interval,true,90,130)[0].status,"Blank");
  assert.equal(cellAt(interval,true,110,150)[0].status,"Visible");
  assert.equal(cellAt(interval,true,330,370)[0].status,"Ended");
  assert.equal(cellAt([{...point,startMs:210,endMs:220}],true,200,240)[0].status,"Visible");
});

test("estimated boundaries, recovered gaps and real samples have distinct captions",()=>{
  const c=compare();
  const at=(key,t)=>cellAt(c.lanes.find(l=>l.key===key).program,true,t,t+40)[0].status;
  assert.equal(at("gaze",400),"Gap");
  assert.equal(at("gaze",500),"Marked");
  assert.equal(at("reach",1100),"Gap");
  assert.equal(at("reach",1200),"Marked");
  assert.equal(at("au6",160),"Estimate");
  assert.equal(at("au6",300),"Marked");
});

test("one editable decision for every shown ID, exact seconds, no invented end or automatic verdict",()=>{
  const c=compare();
  const {headers,rows}=reviewSheet(c);
  assert.deepEqual(rows.map(r=>r[1]),c.records.map(e=>e.id));
  assert.equal(new Set(rows.map(r=>r[1])).size,rows.length);
  assert.ok(rows.every(r=>r.length===headers.length && r[8]===""));
  assert.equal(rows.find(r=>r[12]==="e2")[6],"");
  assert.equal(rows.find(r=>r[3]==="Reaching" && r[2]==="Program")[7],"1.310");
  assert.equal(reviewSheet({...c,language:"he"}).rows.find(r=>r[1]==="A01")[2],"בינה מלאכותית");
});
