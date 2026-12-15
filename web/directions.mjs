// Angles are degrees with positive pitch up. Reliability scores here are
// engineering weights, not independent measurements of statistical confidence.
const sides = ["left", "right"];
const pair = v => v?.length === 2 && v.every(Number.isFinite);
const median = xs => {
  const a = [...xs].sort((x,y)=>x-y);
  return (a[Math.floor((a.length-1)/2)] + a[Math.floor(a.length/2)])/2;
};
const distance = (a,b) => Math.hypot(a[0]-b[0], a[1]-b[1]);
const reliable = o => o?.head?.source === "face_mesh" && o.reason !== "subject_rejected" &&
  !["conflict","head_conflict"].includes(o.passes);

export function chooseDirection(row, o, mode) {
  if (o?.reason==="subject_rejected" || ["conflict","head_conflict"].includes(o?.passes)) {
    return {row:[row[0]], source:"tracking_conflict"};
  }
  const fit = o?.mesh, c = fit?.candidate;
  const available = row.length === 3 && row.every(Number.isFinite);
  if (!reliable(o) || o.timestamp_ms!==row[0] || !pair(c?.gaze) || ![fit.error,c.sigma,c.spread].every(Number.isFinite) ||
      !sides.every(k=>o[k]?.status === "ok" && o[k].opening >= .10 && fit.lids?.[k]?.visible >= .23)) {
    return {row, source: available ? "original" : "missing"};
  }
  const visibility = Math.min(...sides.map(k=>fit.lids[k].visible));
  // Increase uncertainty for weak eye fits and diverging binocular directions.
  // Unlike the control, this does not suppress good estimates purely because
  // they disagree with the old model.
  const fitNoise = Math.hypot(2, c.sigma, 60*fit.error, c.spread/3, 8*Math.max(0,.60-visibility));
  const passDelta = pair(o.forward_direction) && pair(o.backward_direction)
    ? distance(o.forward_direction,o.backward_direction) : 6;
  const oldNoise = Math.hypot(o.eyes?.eyes_used === 2 ? 4 : 7, passDelta/2);
  const delta = available ? distance(c.gaze,row.slice(1)) : null;
  if (!available && (visibility < .4 || c.spread > 10 || fitNoise > 6)) {
    return {row, source:"missing"};
  }
  if (mode === "adaptive" && delta > 24 && Math.max(fitNoise,oldNoise) < 2*Math.min(fitNoise,oldNoise)) {
    return {row:[row[0]], source:"model_conflict", delta};
  }
  const weight = !available || mode === "independent" ? 1 : oldNoise**2/(oldNoise**2+fitNoise**2);
  const angles = weight === 1 ? c.gaze : c.gaze.map((x,k)=>row[k+1]+weight*(x-row[k+1]));
  return {row:[row[0],...angles], source:weight===1 ? "independent" : "adaptive", delta, weight};
}

// Express the optical-axis bias in a rotating head frame. A constant
// screen-space offset would point the wrong way as the subject rolls.
const rad = Math.PI/180;
const vector = ([a,b]) => [Math.sin(a*rad)*Math.cos(b*rad),Math.sin(b*rad),Math.cos(a*rad)*Math.cos(b*rad)];
const angles = ([x,y,z]) => [Math.atan2(x,z)/rad,Math.atan2(y,Math.hypot(x,z))/rad];
const apply = (R,v) => R.map(row=>row.reduce((s,x,i)=>s+x*v[i],0));
const local = (R,gaze) => angles(apply(R[0].map((_,i)=>R.map(row=>row[i])),vector(gaze)));
const rotation = o => {
  const r=o?.fitActive && o.mesh.rotation;
  return r?.length===3 && r.every(row=>row?.length===3 && row.every(Number.isFinite)) ? r : null;
};

export function removeBias(row, o, offset) {
  const R=rotation(o);
  if (!R || row.length!==3 || !row.every(Number.isFinite) || o.timestamp_ms!==row[0] ||
      !reliable(o)) return row;
  const corrected=local(R,row.slice(1)).map((v,i)=>v-offset[i]);
  return [row[0], ...angles(apply(R,vector(corrected)))];
}

// User-confirmed windows only. Summarize each stable run once, so long clips
// and repeated frames cannot dominate. Do not extrapolate a per-axis gain
// from a single reference direction.
export function cameraBias(samples, observations, intervals) {
  if (!intervals?.length) return null;
  const centers = [];
  let count=0, cursor=0;
  for (const [start,end] of [...intervals].sort((a,b)=>a[0]-b[0])) {
    let run=[], best=[];
    for (;cursor<samples.length;cursor++) {
      const i=cursor, row=samples[i];
      if (row[0]<start) continue;
      if (row[0]>=end) break;
      const o=observations[i];
      if (row.length!==3 || !row.every(Number.isFinite) || o?.timestamp_ms!==row[0] ||
          !reliable(o) || !rotation(o) || o.passes!=="both" || o.eyes?.eyes_used!==2 ||
          !sides.every(k=>o[k]?.status==="ok" && o[k].opening>=.2 &&
            (!o.fitActive || o.mesh.lids?.[k]?.visible>=.4))) {
        run=[];
        continue;
      }
      if (run.length && (row[0]<=run.at(-1)[0] || row[0]-run.at(-1)[0]>100)) run=[];
      const R=rotation(o), target=local(R,[0,0]);
      const residual=local(R,row.slice(1)).map((v,i)=>v-target[i]);
      run.push([row[0],...residual]);
      if (run.length>best.length) best=run;
    }
    if (best.length<5 || best.at(-1)[0]-best[0][0]<200) continue;
    const center=[1,2].map(k=>median(best.map(r=>r[k])));
    if (Math.hypot(...center)>30 || best.filter(r=>distance(center,r.slice(1))<=6).length < .8*best.length) continue;
    centers.push(center);
    count+=best.length;
  }
  if (!centers.length) return {active:false, reason:"No stable binocular window of at least 200 ms."};
  const offset=[0,1].map(k=>median(centers.map(c=>c[k])));
  if (centers.some(c=>distance(c,offset)>8) || Math.hypot(...offset)>25) {
    return {active:false, reason:"Calibration positions disagree or the offset exceeds 25°."};
  }
  return {active:true, offset, count, windows:centers.length};
}

// A head-fixed iris offset is positive up, while pixel y is positive down.
// Keep openings and offsets in units of each eye's width. Look for sustained
// bilateral descent and a second cue, never eye closure alone.
export function socketDescent(frames, usePixels=true, partialBaseline=null) {
  const usable = f => {
    const o=f.obs;
    return o?.fitActive && reliable(o) && Math.abs(o.head.yaw_deg)<30 &&
      Math.abs(o.head.pitch_deg)<35 && o.mesh.error <= .045 && f.reason!=="blink" &&
      sides.every(k=>{
        const eye=o[k], lid=o.mesh.lids?.[k];
        return ["ok","narrow"].includes(eye?.status) && eye.width_px>=12 &&
          eye.opening>=.035 && Number.isFinite(eye.center_error) && eye.center_error<=.05 &&
          Number.isFinite(eye.lid_error) && eye.lid_error<=.035 &&
          lid?.visible>=.12 && pair(lid.iris);
      });
  };
  const anchors=frames.filter(f=>usable(f) && f.obs.passes==="both" && f.offset!=null &&
    sides.every(k=>f.obs[k].opening>=.25 && f.obs.mesh.lids[k].visible>=.55));
  if (anchors.length<30 || anchors.at(-1).time-anchors[0].time<1000) return null;
  const base=sides.map(k=>{
    const pixels=anchors.map(f=>f.obs.pixels?.[k]).filter(p=>p?.quality>=.25 && Number.isFinite(p.y));
    return {opening:median(anchors.map(f=>f.obs[k].opening)),
      y:median(anchors.map(f=>f.obs.mesh.lids[k].iris[1])),
      pixel:pixels.length>=30 ? median(pixels.map(p=>p.y)) : null};
  });
  let count=0, run=[];
  function finish() {
    const strong=run.filter(f=>f.socket.strong);
    const ms=strong.reduce((n,f)=>n+Math.min(100,f.end-f.time),0);
    if (strong.length>=4 && ms>=200 && ms>=.60*(run.at(-1).end-run[0].time)) {
      for (const f of run) {
        // Never replace an existing away reason, or bridge a missing eye.
        if (f.raw==="away" || f.steadyPair || !f.socket.visible) continue;
        Object.assign(f,{raw:"away",support:"borderline",reason:"socket_down"});
        count++;
      }
    }
    run=[];
  }
  for (const f of frames) {
    if (run.length && (f.time<=run.at(-1).time || f.time-run.at(-1).time>100)) finish();
    if (!usable(f)) { finish(); continue; }
    const o=f.obs;
    const shift=sides.map((k,i)=>base[i].y-o.mesh.lids[k].iris[1]);
    const aperture=sides.map((k,i)=>o[k].opening/base[i].opening);
    const visible=sides.every(k=>o.mesh.lids[k].visible>=.23);
    const pixel=usePixels && sides.every((k,i)=>base[i].pixel!=null && o.pixels?.[k]?.quality>=.25 &&
      o.pixels[k].y-base[i].pixel>=.04);
    const descent=Math.min(...shift), opening=Math.max(...aperture);
    const strong=visible && ((descent>=.030 && opening<.78) ||
      (pixel && descent>=.012 && opening<.88));
    f.socket={shift,visible,pixel,strong,
      openPair:visible && Math.min(...aperture)>=.60 &&
        (aperture[0]+aperture[1])/2>=.75 && !pixel && !strong};
    if (strong || (visible && descent>=.018 && opening<.8)) run.push(f);
    else finish();
  }
  finish();
  const result={anchors:anchors.length, count};
  if (usePixels && partialBaseline && base.some(b=>b.pixel!=null)) {
    result.extended = extendDescent(frames, partialBaseline, base);
  }
  return result;
}

// Continue an established downward movement into partial occlusion only
// while both irises remain displaced. Each frame must have head-relative
// and corner-relative evidence. Pixel support must persist in the extension.
function extendDescent(frames, baseline, base) {
  const prior = new Set(["socket_down","pixel_down","downward_proxy","downward_sequence","downward_gradual"]);
  const weak = new Set(["narrow_eyes","angle_boundary","elevation_conflict"]);
  const visibleEye=(o,k)=>o[k].status==="ok" && o[k].opening>=.10 && o.mesh.lids[k].visible>=.30;
  let start=null, last=null, pending=[], pixelThrough=null, pixelMs=0, count=0;
  function finish() {
    if (pending.length>=3) {
      const duration=pending.at(-1).end-pending[0].time;
      if (pending.at(-1).time-pending[0].time>=200 && pixelMs>=duration/2) {
        for (const f of pending) {
          f.partialReason=f.reason;
          Object.assign(f,{reason:"partial_down",raw:"away",support:"borderline"});
          count++;
        }
      }
    }
    start=last=pixelThrough=null;
    pending=[];
    pixelMs=0;
  }
  for (const f of frames) {
    const o=f.obs;
    if (last && (f.time!==last.end || f.time<=last.time || f.time-last.time>100)) finish();
    // socket is present only after the two-eye geometry, visibility,
    // measurement quality, blink and head-pose checks in socketDescent.
    if (!f.socket || f.steadyPair || o.passes!=="both" || f.inferred || !o.eyes ||
        !(f.end>f.time && f.end-f.time<=100) ||
        Math.min(...f.socket.shift)<.03 ||
        !sides.every(k=>Number.isFinite(o[k].iris_y) && o[k].iris_y-baseline[k].y>=.035 && o[k].opening<=baseline[k].opening*.7) ||
        !sides.some(k=>visibleEye(o,k))) {
      finish();
      continue;
    }
    if (f.raw==="away" && prior.has(f.reason)) {
      if (pending.length) finish();
      start??=f.time;
    } else if (f.raw==="uncertain" && weak.has(f.reason) && start!=null && f.time-start>=300) {
      const supported=sides.some((k,i)=>visibleEye(o,k) &&
        base[i].pixel!=null && o.pixels?.[k]?.quality>=.25 &&
        Number.isFinite(o.pixels[k].y) && o.pixels[k].y-base[i].pixel>=.04);
      pixelThrough??=f.time;
      if (supported) {
        pixelMs+=f.end-f.time;
        pixelThrough=f.end;
      } else if (f.end-pixelThrough>250) {
        finish();
        continue;
      }
      pending.push(f);
    } else {
      finish();
      continue;
    }
    last=f;
  }
  finish();
  return count;
}
