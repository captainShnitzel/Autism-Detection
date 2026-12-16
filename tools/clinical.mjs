// Replay a track with the same opening settings as the web UI. Labels are
// parsed by the Python reader and arrive on stdin, after measurement.
import {readFileSync} from "node:fs";
import {gunzipSync} from "node:zlib";
import {detectGaze} from "../web/gaze.mjs";
import {clinicalReview,scoreReview} from "../web/clinical.mjs";

try {
  const [trackFile,duration,armFile]=process.argv.slice(2);
  const ms=Number(duration);
  if (!trackFile || !Number.isSafeInteger(ms) || ms<=0)
    throw Error("Usage: node tools/clinical.mjs track.json.gz duration_ms [movement.json] < row.json");
  const track=JSON.parse(gunzipSync(readFileSync(trackFile)));
  if (!track.gaze?.length || track.gaze.length!==track.observations?.length ||
      track.gaze.some(([t],i)=>t!==track.observations[i].timestamp_ms || !Number.isSafeInteger(t) ||
        t<0 || t>=ms || (i>0 && t<=track.gaze[i-1][0]))) throw Error("Check timestamps and clip duration.");
  const result=detectGaze(track.gaze,ms,"camera",track.observations,true,true,true,true,true,
    {fit:true,confirmReturns:true,estimator:"legacy",sideTurns:true,enhancedMotion:true});
  const arms=armFile ? JSON.parse(readFileSync(armFile)) : null;
  if (arms && (arms.frames!==track.gaze.length || Math.abs(arms.durationMs-ms)>100))
    throw Error("Movement results do not match the track length.");
  const review=clinicalReview(track,result,arms);
  const labels=JSON.parse(readFileSync(0,"utf8").replace(/^\uFEFF/,""));
  const {events,coverage,expressions}=review;
  console.log(JSON.stringify({durationMs:ms,method:expressions.method,events,coverage,
    departures:result.events,scores:scoreReview(review,labels)},null,2));
} catch (error) {
  console.error(error.message);
  process.exitCode=1;
}
