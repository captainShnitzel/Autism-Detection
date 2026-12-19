import {timecode} from "./metrics.mjs";
import {unitVector} from "./motion.mjs";
import {expressionState} from "./smiles.mjs";

const left = 43;
const right = 12;
export const reviewColors = {
  toward: "#338b80", away: "#d18438", uncertain: "#c2cad4",
  candidate: "#c2547c", mouth: "#288acc", smiling: "#7955af", absent: "#edf1f5", disengagement: "#ed455d",
};

export function departureMarker(ctx, x, tip, size) {
  ctx.fillStyle = reviewColors.disengagement;
  ctx.beginPath();
  ctx.moveTo(x - size / 2, tip - size);
  ctx.lineTo(x + size / 2, tip - size);
  ctx.lineTo(x, tip);
  ctx.fill();
}

function canvasContext(canvas) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  const context = canvas.getContext("2d");
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  return {context, width, height};
}

export function drawTimeline(canvas, result, points, playheadMs, durationMs) {
  const {context, width, height} = canvasContext(canvas);
  if (!durationMs || width <= left + right) return;
  const top = 10;
  const bottom = height - 43;
  const plotWidth = width - left - right;
  const largest = points.reduce((max, point) => Math.max(max, point.rate ?? 0), 0);
  const limit = Math.max(2, 2 * Math.ceil(largest / 2));
  const xAt = ms => left + plotWidth * ms / durationMs;
  const yAt = rate => bottom - (bottom - top) * rate / limit;

  context.font = "11px system-ui";
  context.textBaseline = "middle";
  context.textAlign = "right";
  for (const mark of [0, limit / 2, limit]) {
    const y = yAt(mark);
    context.strokeStyle = "#d9e2e9";
    context.beginPath();
    context.moveTo(left, y);
    context.lineTo(width - right, y);
    context.stroke();
    context.fillStyle = "#526176";
    context.fillText(String(mark), left - 6, y);
  }

  context.strokeStyle = "#14796e";
  context.lineWidth = 1.8;
  context.beginPath();
  let connected = false;
  for (const point of points) {
    if (point.rate === null) {
      connected = false;
      continue;
    }
    const x = xAt(point.endMs);
    const y = yAt(point.rate);
    if (connected) context.lineTo(x, y);
    else context.moveTo(x, y);
    connected = true;
  }
  context.stroke();
  context.fillStyle = "#14796e";
  for (const point of points) {
    if (point.rate !== null) context.fillRect(xAt(point.endMs) - 1, yAt(point.rate) - 1, 2, 2);
  }

  const stripY = bottom + 9;
  context.fillStyle = "#e6edf3";
  context.fillRect(left, stripY, plotWidth, 9);
  for (const span of result?.spans || []) {
    context.fillStyle = reviewColors[span.kind];
    context.fillRect(xAt(span.startMs), stripY, xAt(span.endMs) - xAt(span.startMs), 9);
  }
  context.fillStyle = "#1547ac";
  for (const s of result?.focus ?? []) {
    context.fillRect(xAt(s.startMs), stripY + 6, xAt(s.endMs)-xAt(s.startMs), 3);
  }
  for (const event of result?.events || []) {
    departureMarker(context, xAt(event.startMs), stripY + 3, 9);
  }
  context.lineWidth = 1.6;
  context.strokeStyle = "#6b429c";
  for (const gap of [...(result?.recovered ?? []), ...(result?.candidates ?? [])]) {
    const x = xAt(gap.endMs);
    const y = stripY - 12;
    context.beginPath();
    context.moveTo(x, y - 4);
    context.lineTo(x + 4, y);
    context.lineTo(x, y + 4);
    context.lineTo(x - 4, y);
    context.closePath();
    context.stroke();
  }
  context.lineWidth = 1;
  context.strokeStyle = "#233a50";
  const playX = xAt(Math.min(durationMs, playheadMs));
  context.beginPath();
  context.moveTo(playX, top);
  context.lineTo(playX, stripY + 10);
  context.stroke();
  context.fillStyle = "#526176";
  for (const fraction of [0, .25, .5, .75, 1]) {
    if (width < 340 && (fraction === .25 || fraction === .75)) continue;
    const ms = fraction * durationMs;
    context.textAlign = fraction === 0 ? "left" : fraction === 1 ? "right" : "center";
    const label = timecode(ms);
    context.fillText(durationMs < 10000 ? label.slice(0, -2) : label.split(".")[0], xAt(ms), stripY + 20);
  }
}

export function timeAtPointer(canvas, clientX, durationMs) {
  const box = canvas.getBoundingClientRect();
  const fraction = (clientX - box.left - left) / (box.width - left - right);
  return Math.max(0, Math.min(durationMs, Math.round(durationMs * fraction)));
}

const armColors = ["#31efc2", "#ffab40"];

// Draw only adjacent observed joints. A visible shoulder and wrist alone
// cannot tell us where the elbow is, even if a nearby frame has all three.
function drawArms(ctx, links, bounds, scale, radius, surface) {
  const [left,top,width,height] = bounds;
  const toPixel = p => {
    if (p?.length !== 2 || !p.every(v => Number.isFinite(v) && v >= 0 && v <= 1)) return null;
    return [left+p[0]*width, top+p[1]*height];
  };
  const outline = "#0b1c31";
  ctx.save();
  ctx.beginPath();
  ctx.rect(...bounds);
  ctx.clip();
  ctx.lineCap = ctx.lineJoin = "round";
  for (const [i,color] of armColors.entries()) {
    if (links[i]?.length !== 3) continue;
    const chain = links[i].map(toPixel);
    const [shoulder,elbow,wrist] = chain;
    if (!elbow || (!shoulder && !wrist)) continue;
    ctx.beginPath();
    ctx.moveTo(...(shoulder || elbow));
    ctx.lineTo(...elbow);
    if (wrist) ctx.lineTo(...wrist);
    ctx.lineWidth = 4.4*scale;
    ctx.strokeStyle = outline;
    ctx.stroke();
    ctx.lineWidth = 2.3*scale;
    ctx.strokeStyle = color;
    ctx.stroke();
    chain.forEach((p,j)=>{
      if (!p) return;
      surface?.include(...p);
      ctx.beginPath();
      ctx.arc(...p,(radius+(j===2 ? 3 : 1.7))*scale,0,2*Math.PI);
      ctx.fillStyle = j===2 ? outline : color;
      ctx.fill();
      ctx.lineWidth = (j===2 ? 2.1 : 1.3)*scale;
      ctx.strokeStyle = j===2 ? color : outline;
      ctx.stroke();
    });
  }
  ctx.restore();
}

// Use the same source coordinates in the player, frame plot and optional MP4 layer.
// Profile landmarks are a separate diagnostic trace. Do not use them for
// eye vectors or carry them across missing/unreadable sample windows.
export function profileAt(rows, ms) {
  if (!rows?.length) return null;
  let lo=0, hi=rows.length;
  while(lo<hi) {
    const mid=(lo+hi)>>1;
    if(rows[mid][0]<=ms) lo=mid+1;
    else hi=mid;
  }
  const row=rows[lo-1];
  return row && ms<row[1] && ms-row[0]<135 ? row[2] : null;
}

export function drawEyeOverlay(
  canvas,
  video,
  track,
  mediaTime,
  gazeKind,
  {radius = 2.2, opacity = 1, visible = true, frames, showHead, showGaze, vectorScale = 1,
    showEyes = true, showMouth = true, armJoints, profileMarkers, surface} = {},
) {

  const {context, width, height} = surface ?? canvasContext(canvas);

  if (!track || !video.videoWidth || !width || !height) {
    return;
  }

  const ms = Math.round(mediaTime * 1000);

  let low = 0;
  let high = track.samples.length;

  while (low < high) {
    const middle = (low + high) >> 1;

    if (track.samples[middle][0] <= ms) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  const sample = track.samples[low - 1];

  if (!sample || ms - sample[0] > 120) return;

  const observation = track.observations?.[low - 1];

  const head = observation?.timestamp_ms === sample[0]
    ? observation.head
    : null;

  const center = track.headCenters?.[low - 1];

  const pose = {
    index: low - 1,
    head,
    located: Boolean(center)
  };

  if (!visible) return pose;

  const scale = Math.min(
    width / video.videoWidth,
    height / video.videoHeight
  );

  const contentWidth = scale * video.videoWidth;
  const contentHeight = scale * video.videoHeight;

  const offsetX = (width - contentWidth) / 2;
  const offsetY = (height - contentHeight) / 2;
  // Leave space between adjacent dots when a portrait clip is shown on a narrow screen.
  const dotScale = Math.min(1, Math.max(.62, Math.min(contentWidth, contentHeight) / 240));

  context.save();
  context.globalAlpha = opacity;

  const links = ms-sample[0] < 100 && armJoints?.[sample[0]];
  if (links) drawArms(context, links, [offsetX,offsetY,contentWidth,contentHeight], dotScale, radius, surface);

  const profile=sample.length<3 ? profileAt(profileMarkers,ms) : null;
  // Draw a hollow circle when only the head is located.
  if (showEyes && sample.length < 3 && !profile && center) {

    surface?.include(offsetX + center[0]*contentWidth, offsetY + center[1]*contentHeight);
    context.strokeStyle = "#fff0a0";
    context.beginPath();

    context.arc(
      offsetX + center[0] * contentWidth,
      offsetY + center[1] * contentHeight,
      radius * 2,
      0,
      Math.PI * 2
    );

    context.stroke();
  }

  const dot = (u, v, color, r) => {
    if (!Number.isFinite(u) || !Number.isFinite(v) || u < 0 || u > 1 || v < 0 || v > 1) return;
    const x = offsetX + u*contentWidth, y = offsetY + v*contentHeight;
    surface?.include(x, y);
    context.beginPath();
    context.arc(x, y, r * dotScale, 0, Math.PI * 2);
    context.strokeStyle = "#122034";
    context.lineWidth = .8 * dotScale;
    context.stroke();
    context.fillStyle = color;
    context.fill();
  };
  if (showEyes && sample.length >= 3) {
    for (let index = 0; index < track.indices.length; index++) {
      const color = track.indices[index] >= 468
        ? "#fff0a0"
        : gazeKind === "away"
          ? "#ffc47f"
          : gazeKind === "uncertain"
            ? "#cdd7e2"
            : "#62e9d0";

      dot(sample[index*2 + 1], sample[index*2 + 2], color, radius);
    }
  }

  // A verified mouth crop can exist even when the eyes were unavailable.
  const lips = track.lipSamples?.[pose.index];
  if (profile) {
    if (showEyes) for (const [x,y] of profile.slice(0,5)) dot(x,y,"#cdd7e2",radius*.8);
    if (showMouth && !lips) for (const [x,y] of profile.slice(5)) dot(x,y,"#ffb76f",radius);
  }
  if (showMouth && lips) {
    for (let i = 0; i < lips.length; i++) {
      if (!lips[i]) continue;
      const id = track.lipIndices[i];
      const corner = id === 61 || id === 291;
      const color = corner ? "#ffda34" : i < 20 ? "#ff9e58" : "#fff6df";
      dot(lips[i][0], lips[i][1], color, radius * (corner ? 1.6 : .85));
    }
  }

  context.restore();

  const frame = frames?.[pose.index];
  if (!frame?.motion || frame.time !== sample[0]) return pose;
  const point = id => {
    const i = track.indices.indexOf(id);
    if (i < 0 || sample.length < 2*i + 3) return null;
    return [sample[2*i+1], sample[2*i+2]];
  };
  const arrow = (anchor, vector, color, dashed) => {
    if (!anchor || !vector) return;
    const x = offsetX + anchor[0]*contentWidth, y = offsetY + anchor[1]*contentHeight;
    const length = Math.min(contentWidth, contentHeight) * 0.28 * vectorScale;
    const dx = vector[0]*length, dy = -vector[1]*length;
    const distance = Math.hypot(dx, dy);
    surface?.include(x, y);
    surface?.include(x+dx, y+dy);
    context.save();
    context.beginPath();
    context.rect(offsetX, offsetY, contentWidth, contentHeight);
    context.clip();
    context.translate(x, y);
    context.rotate(Math.atan2(dy, dx));
    context.beginPath();
    if (distance < 5) {
      context.arc(0, 0, 3, 0, Math.PI*2);
    } else {
      context.moveTo(0, 0);
      context.lineTo(distance, 0);
      const cap = Math.min(6, distance/2);
      context.moveTo(distance-cap, -cap*0.6);
      context.lineTo(distance, 0);
      context.lineTo(distance-cap, cap*0.6);
    }
    if (dashed) context.setLineDash(distance > 16 ? [6, 3] : [2, 2]);
    context.lineCap = "round";
    context.strokeStyle = "#122034";
    context.lineWidth = 3.6;
    context.stroke();
    context.strokeStyle = color;
    context.lineWidth = 2;
    context.stroke();
    context.restore();
  };
  // Interpolated poses stay outside the motion and gaze measurements.
  const inferred = frame.obs?.temporalHead ?? (head?.source === "temporal_3d" ? head : null);
  if (showHead) {
    const vector = inferred ? unitVector(inferred.yaw_deg, inferred.pitch_deg) : frame.motion.headVector;
    arrow(point(1) ?? center, vector, "#48caff", Boolean(inferred));
  }
  const a = point(468), b = point(473);
  if (showGaze && !inferred && a && b) {
    const origin = [(a[0]+b[0])/2, (a[1]+b[1])/2];
    arrow(origin, frame.motion.gazeVector, "#ff74bc", false);
  }
  return pose;
}


// Orthographic inspection of the same head-relative model used for fitting.
export function drawModel(canvas, template, model, degrees, eyes=null) {
  const ctx=canvas.getContext("2d");
  ctx.fillStyle="#102233";
  ctx.fillRect(0,0,520,330);
  ctx.fillStyle="white";
  ctx.font="15px system-ui";
  if (!model?.rotation || !template) {
    ctx.fillText("No 3D fit at this frame",18,32);
    return;
  }
  const angle=degrees*Math.PI/180;
  const pose=point=>model.rotation.map(row=>row.reduce((v,x,i)=>v+x*point[i],0));
  const project=([x,y,z])=>[260+138*(x*Math.cos(angle)+z*Math.sin(angle)),165-138*y];
  const line=(start,ray,color)=>{
    const end=start.map((x,i)=>x+ray[i]*.83);
    ctx.strokeStyle=color;
    ctx.lineWidth=2;
    ctx.beginPath();
    ctx.moveTo(...project(start));
    ctx.lineTo(...project(end));
    ctx.stroke();
    ctx.fillStyle=color;
    ctx.beginPath();
    ctx.arc(...project(end),3,0,2*Math.PI);
    ctx.fill();
  };
  const points=template.map(pose);
  ctx.fillStyle="#82cef5";
  for (const point of points.slice(0,468)) {
    const [x,y]=project(point);
    ctx.fillRect(x-1.2,y-1.2,2.4,2.4);
  }
  line(points[1],[0,0,1],"#fbfcff");
  line(points[1],pose([0,0,1]),"#31acff");
  // Eye fit coordinates use local widths. Transform each socket with the head.
  for (const [key,a,b,i] of [["right",33,133,468],["left",362,263,473]]) {
    const eye=eyes?.[key];
    let origin=points[i];
    if (eye) {
      const width=Math.hypot(...template[a].map((v,k)=>v-template[b][k]));
      origin=pose(eye.center.map((v,k)=>(template[a][k]+template[b][k])/2+v*width));
      ctx.beginPath();
      ctx.arc(...project(origin),138*width*eye.radius,0,2*Math.PI);
      ctx.strokeStyle="#78ebc9";
      ctx.lineWidth=1.3;
      ctx.stroke();
    }
    if (model.gaze) line(origin,model[key],"#ff8bbe");
  }
  ctx.fillStyle="white";
  ctx.fillText("View "+degrees+"°" + (model.before_ms != null ? " · Inferred head pose" : ""),12,22);
}

// Reserve a strip above the gaze lane so a marker never hides a short event.
export function laneLayout(height) {
  const top = Math.round(height * 10 / 45);
  const lane = Math.round(height / 3);
  return {top, lane, lower:height - lane};
}

// Build once per review, then move the playhead separately during playback.
export function drawReviewLanes(canvas, result) {
  const {context: ctx, width, height} = canvasContext(canvas);
  if (result && width && height) paintReviewLanes(ctx, result, width, height);
}

// Both the GUI and MP4 use the timestamps of counted departures. A clip
// starting away and a gap excluded by the review settings have no marker.
export function paintReviewLanes(ctx, result, width, height) {
  const x = ms => width * ms / result.durationMs;
  const {top, lane, lower} = laneLayout(height);
  const band = (start, end, y, color) => {
    ctx.fillStyle = color;
    ctx.fillRect(x(start), y, x(end) - x(start), lane);
  };
  for (const y of [top, lower]) band(0, result.durationMs, y, reviewColors.uncertain);
  for (const span of result.spans)
    band(span.startMs, span.endMs, top, reviewColors[span.kind]);
  for (const f of result.frames)
    if (f.inferred) band(f.time, f.end, top, reviewColors.uncertain);
  // Draw contiguous runs together to avoid seams and sub-pixel dropouts.
  let run;
  const paint = () => {
    if (run && run.kind !== "uncertain") band(run.start, run.end, lower, reviewColors[run.kind]);
  };
  for (const frame of result.expressions.frames) {
    const kind = expressionState(frame);
    if (run?.end === frame.time && run.kind === kind) run.end = frame.end;
    else {
      paint();
      run = {start:frame.time, end:frame.end, kind};
    }
  }
  paint();
  for (const event of result.events) departureMarker(ctx, x(event.startMs), top, top * .9);
}

// Snap only clicks in the marker strip. Both color bands retain free seeking.
export function reviewTimeAtPointer(result, bounds, clientX, clientY) {
  const x = Math.max(0, Math.min(bounds.width, clientX - bounds.left));
  const {top} = laneLayout(bounds.height);
  let ms = result.durationMs * x / bounds.width;
  if (clientY - bounds.top <= top) {
    let closest = top * .65;
    for (const event of result.events) {
      const distance = Math.abs(x - bounds.width * event.startMs / result.durationMs);
      if (distance <= closest) {
        ms = event.startMs;
        closest = distance;
      }
    }
  }
  return ms;
}
