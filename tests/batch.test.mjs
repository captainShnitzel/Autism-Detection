import test from "node:test";
import assert from "node:assert/strict";
import {batchDemos, demoStatus, readAnnotations, verifyQueued} from "../web/batch.mjs";

function original(n) {
  return {
    id:"Demo_"+n, sha256:n.toString(16).padStart(64,"0"), source_frame_count:50, duration_s:2,
    reference:{gaze:null,away:null,smile:[[0.1,0.3]],au12:null,au6:null,reach:null,gesture:null},
    observations:[{id:"S1",measure:"smile",start_s:0.1,end_s:0.3,status:"Likely",positive:true}],
  };
}
const combined=(...videos)=>({id:"gaze-visual-annotations",version:"1.0",dataset_revision:"2.1",videos});
const empty=()=>({queue:{},projects:{},found:[]});
const [demo]=batchDemos(combined(original(5)));
const active={number:5,enabled:true,playback:true};

test("reads one combined file with a UTF-8 BOM and orders demos numerically",async()=>{
  const input=combined(original(10),original(1),original(2));
  const parsed=await readAnnotations({size:1000,text:async()=>"\uFEFF"+JSON.stringify(input)});
  const list=batchDemos(parsed);
  assert.deepEqual(list.map(v=>v.n),[1,2,10]);
  assert.equal(list[2].visual.projectId,input.videos[0].sha256);
  assert.equal(list[2].visual.aiRevision,"2.1");
  assert.equal(list[2].visual.records[0].startMs,100);
  await assert.rejects(readAnnotations({size:17*1024*1024}),/16 MB/);
  await assert.rejects(readAnnotations({size:1,text:async()=>"{"}),/valid/);
});

test("rejects ambiguous identity, unsupported formats and repeated recordings",()=>{
  for (const value of [null,combined(),{...combined(original(3)),version:"2"}])
    assert.throws(()=>batchDemos(value),/combined/);
  for (const id of ["demo 01","Demo_0","unknown","Demo_2\nfile"])
    assert.throws(()=>batchDemos(combined(original(1),{...original(2),id})),/unique/);
  for (const sha256 of [original(1).sha256,"../data","0".repeat(63),null])
    assert.throws(()=>batchDemos(combined(original(1),{...original(2),sha256})),/hashes/);
});

test("one invalid annotation cannot blank or block another demo",()=>{
  const bad={...original(2),observations:[]};
  const [first,second]=batchDemos(combined(original(1),bad));
  assert.equal(first.visual.records.length,1);
  assert.match(second.error,/disagree/);
  assert.equal(demoStatus(second,empty()).type,"bad");
  assert.ok(!demoStatus(second,empty()).eligible);
});

test("an original is required even for a cached project and can be rediscovered",()=>{
  const data=empty();
  assert.ok(demoStatus(demo,data).missing);
  data.projects[demo.key]={linked:false,face:true};
  assert.ok(demoStatus(demo,data).missing);
  data.found.push(demo.key);
  assert.ok(demoStatus(demo,data).eligible);
  data.found=[];
  data.projects[demo.key]={linked:true,face:false};
  assert.ok(demoStatus(demo,data).eligible);
  data.projects[demo.key]={invalid:true};
  assert.ok(!demoStatus(demo,data).eligible);
});

test("existing assignments, withdrawals and alias collisions stay out of the selection",()=>{
  const data=empty();
  data.projects[demo.key]={linked:true};
  for (const entry of [active,{...active,enabled:false},{...active,playback:false},{...active,number:4}]) {
    data.queue={[demo.key]:entry};
    assert.ok(!demoStatus(demo,data).eligible);
  }
  data.queue={other:{...active,enabled:false}};
  assert.match(demoStatus(demo,data).label,/Another recording/);
});

test("success requires an active, matching numbered entry and verified playback",()=>{
  for (const entry of [undefined,{...active,number:9},{...active,enabled:false},{...active,playback:false}])
    assert.throws(()=>verifyQueued(demo,{[demo.key]:entry}),/verify/);
  assert.doesNotThrow(()=>verifyQueued(demo,{[demo.key]:active}));
  const saved={...empty(),queue:{[demo.key]:active}};
  assert.equal(demoStatus(demo,saved).label,"Already queued");
  assert.equal(demoStatus(demo,saved,{type:"bad",label:"Export failed"}).type,"bad");
});
