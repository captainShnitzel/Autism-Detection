// Pixel measurements share the face crop with the mesh, but use no iris landmarks.
// x right, y down in eye-width units. Camera pitch is positive upward.
const sides = ["left","right"];
const median = xs => xs.sort((a,b)=>a-b)[Math.floor(xs.length/2)];
const bound = (x,m) => Math.max(-m, Math.min(m,x));

function valid(o, row) {
  return row?.length >= 3 && row.slice(0,3).every(Number.isFinite) &&
    o?.timestamp_ms === row[0] && o.eyes?.eyes_used === 2 &&
    o.reason !== "subject_rejected" && o.passes === "both" &&
    Math.abs(o.head?.yaw_deg) < 30 && Math.abs(o.head.pitch_deg) < 35 &&
    sides.every(s => {
      const p = o.pixels?.[s], eye = o[s];
      return eye?.status === "ok" && eye.opening >= .14 && p?.quality >= .25 &&
        [p.x,p.y,eye.horizontal,eye.iris_y].every(Number.isFinite);
    });
}

export function calibrate(rows, observations, legacyElevation=true) {
  const anchors = observations.filter((o,i) => valid(o,rows[i]) &&
    Math.abs(o.head.yaw_deg)<18 && sides.every(s=>o[s].opening>=.25 && o.pixels[s].quality>=.45));
  if (anchors.length < 30 || anchors.at(-1).timestamp_ms-anchors[0].timestamp_ms < 1000) return null;
  const base = {};
  for (const s of sides) {
    base[s] = {
      x: median(anchors.map(o=>o.pixels[s].x-o[s].horizontal)),
      y: median(anchors.map(o=>o.pixels[s].y-o[s].iris_y)),
      center: legacyElevation && median(anchors.map(o=>o.pixels[s].y)),
      opening: legacyElevation && median(anchors.map(o=>o[s].opening))
    };
  }
  const details = [];
  const samples = rows.map((row,i)=>{
    const o = observations[i];
    if (!valid(o,row)) return row;
    const [l,r] = sides.map(s=>({
      x:o.pixels[s].x-o[s].horizontal-base[s].x,
      y:o.pixels[s].y-o[s].iris_y-base[s].y,
      down:legacyElevation && o.pixels[s].y-base[s].center
    }));
    const agreement = Math.max(0,1-Math.hypot(l.x-r.x,l.y-r.y)/.16);
    const weight = .5*agreement*Math.min(o.pixels.left.quality,o.pixels.right.quality)*
      Math.cos(o.head.yaw_deg*Math.PI/180);
    if (weight < .08) return row;
    const roll = (o.head.roll_deg ?? 0)*Math.PI/180;
    const c = Math.cos(roll), s = Math.sin(roll);
    const dx = (l.x+r.x)*180/Math.PI, dy = -(l.y+r.y)*.85*180/Math.PI;
    const bearing = o.pixels.bearing;
    const aligned = Boolean(bearing && bearing[0]*s+bearing[1]*c > .85);
    const down = legacyElevation && Math.min(l.down,r.down) > (aligned ? .035 : .05) && weight >= .18 &&
      sides.every(k=>o[k].opening < base[k].opening*.85);
    details[i] = {weight,aligned,down};
    return [row[0],row[1]+bound(weight*(dx*c-dy*s),5),row[2]+bound(weight*(dx*s+dy*c),5)];
  });
  return {samples,details,anchors:anchors.length};
}

// Estimate switching frequency from adjacent strong labels with a prior of
// one switch in 30 observations. Viterbi resolves only measured angle ties.
export function resolve(frames, data, downward, midpoint) {
  let pairs=0, changes=0, adjusted=0, resolved=0, downwardFrames=0;
  const adjacent = (a,b)=>a && b.time>a.time && b.time-a.time<=80 && b.time<=a.end;
  for (const [i,f] of frames.entries()) {
    const d=data.details[i], prev=frames[i-1];
    if (d) {
      f.pixelWeight=d.weight;
      f.fusedAngles=data.samples[i];
      f.targetAligned=d.aligned;
      adjusted++;
      if (downward && d.down && f.reason==="elevation_conflict") {
        Object.assign(f,{raw:"away",reason:"pixel_down",support:"borderline"});
        downwardFrames++;
      }
    }
    if (adjacent(prev,f) && f.support==="two_eyes" && prev.support==="two_eyes" &&
        f.raw!=="uncertain" && prev.raw!=="uncertain") {
      pairs++;
      changes+=Number(f.raw!==prev.raw);
    }
  }
  const p=Math.max(.005,Math.min(.2,(changes+1)/(pairs+30)));
  const cost=Math.log((1-p)/p);
  const eligible = f=>f?.pixelWeight>=.12 && Number.isFinite(f.filtered) &&
    ["eye_direction","open_pair","binocular_margin","angle_boundary","pitch_tie"].includes(f.reason);
  for (let i=0;i<frames.length;) {
    if (!eligible(frames[i])) {i++;continue;}
    const start=i, back=[];
    let scores=[0,0];
    do {
      const f=frames[i];
      const signal=bound((f.filtered-midpoint)/3,3)*(.5+f.pixelWeight);
      const from=[Number(scores[1]-cost>scores[0]),Number(scores[1]>=scores[0]-cost)];
      back.push(from);
      scores=from.map((k,j)=>scores[k]-(k===j?0:cost)+(j ? signal : -signal));
      i++;
    } while (eligible(frames[i]) && adjacent(frames[i-1],frames[i]));
    let state=Number(scores[1]>scores[0]);
    const path=[];
    for(let j=i-1;j>=start;j--) {
      path[j-start]=state ? "away" : "toward";
      state=back[j-start][state];
    }
    // Only revise weak runs bounded by two agreeing, measured observations.
    // A sustained departure gets its own event through the normal dwell rule.
    for (let j=start+1;j<i-1;) {
      const weak = f=>["angle_boundary","binocular_margin"].includes(f.reason);
      if (!weak(frames[j])) { j++; continue; }
      const first=j, kind=frames[j-1].raw;
      while(j<i && weak(frames[j])) j++;
      if (j===i || kind==="uncertain" || frames[j].raw!==kind ||
          frames[j].time-frames[first].time>250 ||
          path.slice(first-start,j-start).some(k=>k!==kind)) continue;
      for(let k=first;k<j;k++) {
        if (frames[k].raw===kind) continue;
        Object.assign(frames[k],{raw:kind,reason:"pixel_temporal",support:"borderline"});
        resolved++;
      }
    }
  }
  return {anchors:data.anchors,adjusted,resolved,downwardFrames,switchProbability:p};
}

export function drawDensity(canvas, frames) {
  const ctx=canvas.getContext("2d"), bins=new Float64Array(60*45);
  for (const f of frames) {
    if (!f.motion.gazeVector || f.inferred || f.kind==="uncertain") continue;
    const [x,y,z]=f.motion.gazeVector;
    const col=Math.floor(30+Math.atan2(x,z)*90/Math.PI);
    const row=Math.floor(22.5-Math.atan2(y,Math.hypot(x,z))*90/Math.PI);
    if (col>=0 && col<60 && row>=0 && row<45) bins[row*60+col]+=Math.max(0,f.end-f.time);
  }
  const peak=Math.max(1,...bins);
  ctx.fillStyle="#142234";
  ctx.fillRect(0,0,360,270);
  bins.forEach((v,i)=>{
    if (!v) return;
    ctx.fillStyle="hsl("+(180-135*Math.sqrt(v/peak))+" 90% 60%)";
    ctx.fillRect(i%60*6,Math.floor(i/60)*6,6,6);
  });
  ctx.fillStyle="#ffffff77";
  ctx.fillRect(180,0,1,270);
  ctx.fillRect(0,135,360,1);
}
