import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";

const ui=readFileSync(new URL("../clinician/public/review.js",import.meta.url),"utf8");
const block=(first,last)=>ui.slice(ui.indexOf("function "+first+"("),ui.indexOf("function "+last+"("));
const preview=block("rows","sourceLabel")+block("intersects","reasonPrompt");
const row=(id,key="au6",startMs=2000,endMs=4000)=>({id,source:id[0],key,startMs,endMs,status:"Marked"});
function warning(records,{editing={},also="",key="au6",decisions={},manual=[],point=false}={}){
  const fields={start:{valueAsNumber:2},end:{valueAsNumber:4},instant:{checked:point},
    measure:{value:key},also:{value:also}};
  const clip={records,manual,decisions,dismissedManual:[],durationMs:5000,pendingIds:[],overlaps:[],overlapCount:0};
  let message;
  runInNewContext(preview+"\npreviewWarnings();",{clip,editing,$:id=>fields[id],names:{},
    text:(id,value)=>{message=value;},show(){}});
  return message;
}

test("manual AU6 preview preserves exact matches, compatible indicators and adjacent intervals",()=>{
  assert.equal(warning([row("P01"),row("A01"),row("A02","au12"),row("P02","smileReview"),
    row("P03","smile"),row("A03","synchrony"),row("P04","au6",4000,4100)]),"");
  assert.match(warning([row("A01","au6",2500,4500)]),/A01/);
  assert.match(warning([row("P01","au6",2000,4001)]),/P01/);
  assert.match(warning([],{manual:[row("H01")]}),/ידני/);
});

test("a linked correction excludes its own rows and still checks both sources for duplicates",()=>{
  const editing=row("A01"), also="P01", rows=[editing,row(also)];
  assert.equal(warning(rows,{editing,also}),"");
  assert.match(warning([...rows,row("P02")],{editing,also}),/P02/);
  assert.match(warning([...rows,row("A02")],{editing,also}),/A02/);
  assert.equal(warning(rows,{editing,also,manual:[row("H01")]}),"");
});

test("points, corrected claims and mutually exclusive directions match server semantics",()=>{
  assert.equal(warning([row("A01","au6",2000,null)],{point:true}),"");
  assert.match(warning([row("A01","au6",2000,2001)],{point:true}),/A01/);
  const absent={...row("A01","gaze"),status:"Absent"};
  assert.equal(warning([absent],{key:"away"}),"");
  assert.match(warning([absent],{key:"gaze"}),/A01/);
  const decisions={A01:{action:"edit",event:{key:"gaze",startMs:2000,endMs:4000}}};
  assert.match(warning([absent],{key:"away",decisions}),/A01/);
  assert.equal(warning([absent],{key:"gaze",decisions}),"");
});

test("Hebrew pair panel explains each server conflict kind and closes when cleared",()=>{
  for(const [kind,label] of Object.entries({timing:"פער בתזמון",duplicate:"כפילות",direction:"סתירה בכיוון המבט",status:"מחלוקת על הממצא"})){
    const all=[row("A01"),row("P01")], clip={pendingIds:[],negativeConflicts:[],overlapCount:1,
      overlaps:[["A01","P01"]],overlapKinds:[kind]};
    const labels={},visible={},node=()=>({append(){},replaceChildren(){}});
    const env={clip,all,pairIndex:0,$:node,node,canEdit:()=>false,sourceLabel:r=>r.id,span:()=>"",
      names:{},states:{},text:(id,v)=>labels[id]=v,show:(id,v)=>visible[id]=v};
    runInNewContext(block("renderChecks","seekPair")+"\nrenderChecks(all);",env);
    assert.equal(labels.pairTitle,label+" · 1 מתוך 1");
    assert.equal(visible.pairs,true);
    clip.overlapCount=0;
    runInNewContext("renderChecks(all);",env);
    assert.equal(visible.pairs,false);
    assert.equal(visible.showPairs,false);
  }
});
