// Compare cached measurements locally, without printing paths or frame records.
import {readFileSync} from "node:fs";
import {pathToFileURL} from "node:url";
import {gunzipSync} from "node:zlib";
import {detectGaze} from "../web/gaze.mjs";
import {reviewGaze, version} from "../web/review.mjs";

export function residuals(before, after, key) {
  if (before.length!==after.length || before.some((f,i)=>f.time!==after[i].time))
    throw Error("Frame timestamps differ.");
  const totals = {n:0, before:0, after:0};
  const valid = f=>!f.inferred && f.motion[key]?.every(Number.isFinite);
  for (let i=1; i<before.length-1; i++) {
    const a=before[i].time-before[i-1].time, b=before[i+1].time-before[i].time;
    if (a<=0 || b<=0 || a>70 || b>70) continue;
    const windows=[before, after].map(frames=>frames.slice(i-1,i+2));
    if (windows.some(seq=>!seq.every(valid))) continue;
    // Compare directions on the same triplets using the actual presentation times.
    const [old, current]=windows.map(([left,center,right])=>{
      const error=center.motion[key].map((x,j)=>
        x-(b*left.motion[key][j]+a*right.motion[key][j])/(a+b));
      return Math.hypot(...error)**2;
    });
    totals.n++;
    totals.before+=old;
    totals.after+=current;
  }
  return totals;
}

function main(args) {
  if (!args.length || args.length%2) throw Error("Use node tools/stability.mjs track.json.gz duration_ms [track.json.gz duration_ms ...]");
  const totals={};
  for (let i=0;i<args.length;i+=2) {
    const track=JSON.parse(gunzipSync(readFileSync(args[i])));
    const ms=Number(args[i+1]);
    if (!Number.isSafeInteger(ms) || !track.gaze?.length || track.gaze.at(-1)[0]>=ms ||
        track.gaze.length!==track.observations?.length ||
        track.gaze.some(([t],j)=>!Number.isSafeInteger(t) || t<0 ||
          t!==track.observations[j]?.timestamp_ms || (j>0 && t<=track.gaze[j-1][0])))
      throw Error("Check duration and timestamp alignment.");
    const old=detectGaze(track.gaze,ms,"camera",track.observations,true,true,true,true,true,
      {fit:true,confirmReturns:true,estimator:"legacy",sideTurns:true,enhancedMotion:true});
    const result=reviewGaze(track,ms);
    for (const key of ["gazeVector","headVector"]) {
      const sums=totals[key]??={n:0,before:0,after:0};
      const part=residuals(old.frames,result.frames,key);
      for (const field of Object.keys(sums)) sums[field]+=part[field];
    }
  }
  for (const [key,{n,before,after}] of Object.entries(totals)) {
    const rms=x=>n ? Math.sqrt(x/n) : null;
    totals[key]={triplets:n, previousRms:rms(before), currentRms:rms(after),
      reductionPct:before ? 100*(1-Math.sqrt(after/before)) : null};
  }
  console.log(JSON.stringify({from:"0.1.25 opening",to:version,clips:args.length/2,...totals},null,2));
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode=1; }
}
