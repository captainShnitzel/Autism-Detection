// Replay the optional pass with the same source timestamps and matching code as the UI.
import {readFileSync} from "node:fs";
import {gunzipSync} from "node:zlib";
import {reviewGaze,version} from "../web/review.mjs";
import {clinicalReview,scoreReview} from "../web/clinical.mjs";
import {modelReview,voteReview,voterReview,modelMeasures} from "../web/scene-review.mjs";

try {
  const [file,run]=process.argv.slice(2);
  if (!file || !run) throw Error("Usage: node tools/compare_models.mjs track.json.gz models.json < labels.json");
  const track=JSON.parse(gunzipSync(readFileSync(file)));
  const pass=JSON.parse(readFileSync(run,"utf8").replace(/^\uFEFF/,""));
  const ms=pass.durationMs;
  if (!Number.isSafeInteger(ms) || ms<=0 || track.gaze?.length!==pass.frames ||
      track.observations?.length!==pass.frames ||
      track.gaze.some(([t],i)=>track.observations[i].timestamp_ms!==t || !Number.isSafeInteger(t) ||
        t<0 || t>=ms || (i && t<=track.gaze[i-1][0]))) throw Error("Check video duration and frame timestamps.");
  const base=reviewGaze(track,ms);
  const current=clinicalReview(track,base);
  base.expressions=current.expressions;
  const learned=modelReview(pass,base);
  const vote=voteReview(pass,base,track);
  const labels=JSON.parse(readFileSync(0,"utf8").replace(/^\uFEFF/,""));
  const summary=review=>{
    const scores=scoreReview(review,labels,review===current && pass.mode==="visible");
    return Object.fromEntries(modelMeasures.map(k=>[k,{observedMs:review.coverage[k],
      intervals:review.events[k],score:scores[k]}]));
  };
  console.log(JSON.stringify({version,mode:pass.mode,backend:pass.backend,durationMs:ms,stats:learned.stats,
    current:summary(current),models:summary(learned),majority:summary(vote),
    controls5Hz:{
      original:summary(voterReview(vote,0)),
      gazeLLEAndInfant:summary(voterReview(vote,1)),
      mobileGazeAndLibreFace:summary(voterReview(vote,2)),
    }},null,2));
} catch (e) {
  console.error(e.message);
  process.exitCode=1;
}
