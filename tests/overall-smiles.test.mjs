import test from "node:test";
import assert from "node:assert/strict";
import {estimateSmiles,expressionReview,overallSmiles} from "../web/smiles.mjs";
import {clinicalReview,clinicalSummaryCsv,eventCsv,expressionCsv,scoreReview} from "../web/clinical.mjs";
import {clipSummary,reviewLabels} from "../web/overlay.mjs";

const span=(startMs,endMs)=>({startMs,endMs});
const bounds=events=>events.map(e=>span(e.startMs,e.endMs));
const clip=expressions=>({expressions,durationMs:2000,observableMs:0,spans:[],intervals:[],events:[],frames:[]});
const asRows=([header,rows])=>rows.map(row=>Object.fromEntries(header.map((key,i)=>[key,row[i]])));

test("overall smiles merge overlapping sources transitively, with no double-counted time",()=>{
  const input={au12:[span(0,300),span(550,900)],smile:[span(100,200)],
    smileReview:[span(250,600),span(900,1200)],mouthMs:1500,jointMs:1200};
  const saved=structuredClone(input);
  const {events,durationMs,validMs}=overallSmiles(input);
  assert.deepEqual(bounds(events),[span(0,900),span(900,1200)]);
  assert.deepEqual(events[0].evidence,["AU12","AU12 + AU6","Joint rise"]);
  assert.equal(durationMs,1200);
  assert.equal(validMs,1500);
  assert.deepEqual(input,saved);
});

test("a sustained corner pull with no scorable cheeks counts once without manufacturing overlap",()=>{
  const observations=Array.from({length:40},(_,i)=>({timestamp_ms:i*50,
    head:{source:"profile_retry",yaw_deg:0,pitch_deg:0},
    expression:{source:"crop_mouth",smileLeft:i<12?.8:0,smileRight:i<12?.8:0}}));
  const x=estimateSmiles(observations,2000),video=clip(x);
  const r=clinicalReview({},video);
  assert.deepEqual(bounds(r.events.smile),[span(0,600)]);
  assert.equal(r.summary.counts.synchrony,null);
  assert.equal(r.summary.counts.smile,1);
  assert.equal(r.summary.smileMs,600);
  assert.equal(r.summary.combinedMs,null);
  assert.equal(reviewLabels(video,100)[1].kind,"mouth");
  assert.equal(reviewLabels(video,800)[1].kind,"uncertain");
  assert.equal(clipSummary(video).find(([key])=>key==="smiles")[2],"1 · 0.6 s");
  const csv=asRows(clinicalSummaryCsv(r,"camera","test"))[0];
  assert.equal(csv.overall_smiles,1);
  assert.equal(csv.combined_smiles,null);
  assert.equal(csv.overall_smile_valid_ms,2000);
});

test("profile-only review contributes measured smiles to the player, reference comparison and CSV",()=>{
  const observations=Array.from({length:40},(_,i)=>({timestamp_ms:i*50}));
  const raw=estimateSmiles(observations,2000);
  const x=expressionReview(raw,null,{validMs:1800,candidates:[span(100,400),span(900,1200)]});
  const video=clip(x),r=clinicalReview({},video);
  assert.equal(r.summary.counts.smile,2);
  assert.equal(r.coverage.smile,1800);
  assert.equal(r.coverage.synchrony,0);
  assert.equal(clipSummary(video).find(([key])=>key==="smiles")[2],"2 · 0.6 s");
  assert.equal(reviewLabels(video,150)[1].kind,"candidate");
  const rows=asRows(expressionCsv({observations},r));
  assert.equal(rows[2].overall_smile,true);
  assert.equal(rows[2].combined_candidate,null);
  assert.equal(rows[8].overall_smile,null);
  const intervals=asRows(eventCsv(r,{},"camera")).filter(e=>e.measure==="smile");
  assert.equal(intervals.length,2);
  assert.equal(intervals[0].smile_evidence,"Profile");
  assert.equal(intervals[0].measured_smile_ms,300);
  const score=scoreReview(r,{smile:[[0,1.9]]}).smile;
  assert.equal(score.matches.tp,0);
  assert.equal(score.overlapMatches.tp,1);
  assert.equal(score.overlapMatches.fp,1);
  assert.equal(scoreReview(r,{smile:[[.4,.9]]}).smile.overlapMatches.tp,0);
  assert.equal(clinicalReview({},clip(raw)).summary.counts.smile,null);
  assert.deepEqual(overallSmiles(expressionReview(raw,null,null)).events,[]);
});

test("a supported mouth group counts once without using a lost fit as measured smile time",()=>{
  const x={au12:[{...span(100,1500),unobservedMs:400}],mouthSamples:[span(100,600),span(1000,1500)],
    au6:[],mouthMs:1600,cheekMs:0,jointMs:0,frames:[],smileReview:[],synchrony:[]};
  const r=clinicalReview({},clip(x));
  assert.equal(r.summary.smileMs,1000);
  assert.equal(r.events.smile.length,1);
  assert.equal(r.events.smile[0].unobservedMs,400);
  const s=scoreReview(r,{smile:[[.6,1]]}).smile;
  assert.equal(s.overlapMatches.tp,0);
  assert.equal(s.predictedMs,1000);
  assert.equal(s.sharedMs,0);
  const both=scoreReview(r,{smile:[[.1,.6],[1,1.5]]}).smile;
  assert.equal(both.overlapMatches.tp,1);
  assert.equal(both.overlapMatches.fn,1);
});

test("a cheek raise by itself never adds a smile or establishes mouth coverage",()=>{
  const x={au6:[span(0,600)],cheekMs:2000,au12:[],synchrony:[],frames:[],jointMs:0,mouthMs:0};
  const r=clinicalReview({},clip(x));
  assert.equal(r.summary.counts.smile,null);
  assert.equal(r.events.smile.length,0);
  assert.equal(scoreReview(r,{smile:[]}).smile.unscored,true);
  x.mouthMs=x.jointMs=2000;
  const observed=clinicalReview({},clip(x));
  assert.equal(observed.summary.counts.smile,0);
  assert.equal(scoreReview(observed,{smile:[]}).smile.overlapMatches.fp,0);
});

test("a point label censors overlap scoring just as it censors strict interval scoring",()=>{
  const x={au12:[span(100,400),span(1200,1500)],au6:[],mouthMs:2000,
    cheekMs:0,jointMs:0,frames:[],synchrony:[]};
  const r=clinicalReview({},clip(x));
  const s=scoreReview(r,{smile:[[.1,.4],[1.2,null],[1.4,1.7]]}).smile;
  assert.equal(s.matches.tp,1);
  assert.equal(s.overlapMatches.tp,1);
  assert.equal(s.overlapMatches.fp,0);
  assert.equal(s.overlapMatches.fn,0);
  assert.equal(s.points.length,1);
});
