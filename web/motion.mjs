// All times are presentation timestamps in ms. These are experimental settings.
export const motionSettings = Object.freeze({
  windowMs: 120, minMs: 60, maxStepMs: 100, fixationMs: 200,
  dispersionDeg: 6, departureDeg: 8, outwardDegSec: 30,
  headDegSec: 20, eyeWidthsSec: 0.18, memoryMs: 500,
});

const cfg = motionSettings;
const norm = Math.hypot;
const valid = pair => pair?.length === 2 && pair.every(Number.isFinite);

// Camera axes: x right, y up, z toward the lens.
export function unitVector(yaw, pitch) {
  if (!valid([yaw, pitch])) return null;
  const y = yaw * Math.PI / 180, p = pitch * Math.PI / 180;
  return [Math.sin(y) * Math.cos(p), Math.sin(p), Math.cos(y) * Math.cos(p)];
}

class MotionTracker {
  samples = [];
  update(time, point, source) {
    const last = this.samples.at(-1);
    if (!valid(point) || !last || source !== last.source || time <= last.time ||
        time - last.time > cfg.maxStepMs) this.samples = [];
    if (!valid(point)) return null;
    this.samples.push({time, point, source});
    while (time - this.samples[0].time > cfg.windowMs) this.samples.shift();
    const first = this.samples[0];
    const dt = (time - first.time) / 1000;
    if (dt * 1000 < cfg.minMs) return null;
    const velocity = point.map((v, i) => (v - first.point[i]) / dt);
    const speed = norm(...velocity);
    const acceleration = last?.velocity
      ? norm(...velocity.map((v, i) => v - last.velocity[i])) * 1000 / (time - last.time)
      : null;
    this.samples.at(-1).velocity = velocity;
    return {velocity, speed, acceleration};
  }
}

export class HeadMotionTracker extends MotionTracker {
  observe(time, head) {
    return this.update(time, [head?.yaw_deg, head?.pitch_deg], head?.source);
  }
}

export class EyeMotionTracker extends MotionTracker {
  observe(time, obs) {
    const eyes = obs?.eyes;
    const side = eyes?.eyes_used === 2 ? "both" : obs?.left?.status === "ok" ? "left" : "right";
    return this.update(time, [eyes?.horizontal_offset, eyes?.vertical_offset], side);
  }
}

export class FixationTracker {
  history = [];
  anchor = null;
  observe(frame, point, head, eyes) {
    const {time, offset, raw} = frame;
    const last = this.history.at(-1);
    if (!valid(point) || !Number.isFinite(offset) || !last || time <= last.time ||
        time - last.time > cfg.maxStepMs) {
      this.history = [];
      this.anchor = null;
    }
    if (!valid(point) || !Number.isFinite(offset)) return null;
    const h = this.history;
    h.push({time, point, offset, raw});
    while (h.length > 1 && time - h[1].time >= cfg.fixationMs) h.shift();
    const spread = [0,1].map(i => {
      const values = h.map(s => s.point[i]);
      return Math.max(...values) - Math.min(...values);
    });
    const dispersion = norm(...spread);
    const stable = time - h[0].time >= cfg.fixationMs && dispersion <= cfg.dispersionDeg;
    if (stable && h.every(s => s.raw === "toward")) {
      this.anchor = {time, point: point.map((_, i) => h.reduce((sum,s) => sum+s.point[i],0)/h.length),
        offset: h.reduce((sum,s) => sum+s.offset,0)/h.length};
    }
    if (this.anchor && time - this.anchor.time > cfg.memoryMs) this.anchor = null;
    const a = this.anchor;
    const prior = h.find(s => time - s.time <= cfg.windowMs);
    const outward = time - prior.time >= cfg.minMs
      ? 1000 * (offset - prior.offset) / (time - prior.time) : null;
    // Compensating eyes can keep gaze stable during a head turn.
    const moving = head?.speed >= cfg.headDegSec || eyes?.speed >= cfg.eyeWidthsSec;
    const departing = Boolean(a && moving && outward >= cfg.outwardDegSec &&
      offset - a.offset >= cfg.departureDeg && norm(point[0]-a.point[0],point[1]-a.point[1]) >= cfg.departureDeg);
    return {stable, dispersion, outward, departing};
  }
}

export function trackMotion(frames, samples) {
  const head = new HeadMotionTracker(), eyes = new EyeMotionTracker(), fixation = new FixationTracker();
  for (const [i, f] of frames.entries()) {
    const obs = f.obs;
    const conflict = obs?.reason === "subject_rejected" || obs?.passes === "head_conflict";
    const down = f.lidDown || ["socket_down","partial_down","pixel_down","downward_proxy","downward_sequence","downward_gradual"].includes(f.reason);
    const usable = !conflict && !down && f.offset != null &&
      !["lid_obscured","blink","narrow_eyes","elevation_conflict"].includes(f.reason);
    const direction = usable ? samples[i].slice(1,3) : null;
    const pose = conflict ? null : obs?.head;
    const h = head.observe(f.time, pose);
    const e = eyes.observe(f.time, usable || (!conflict && down) ? obs : null);
    // Unit direction in the image plane (right, up). No invented 3D depth or pitch.
    const roll = (pose?.roll_deg ?? 0) * Math.PI / 180;
    const simulatedVector = down && pose && f.kind === "away"
      ? [Math.sin(roll), -Math.cos(roll)] : null;
    f.motion = {simulatedVector, head:h, eyes:e, fixation:fixation.observe(f, direction, h, e),
      headVector:unitVector(pose?.yaw_deg, pose?.pitch_deg),
      gazeVector:direction && unitVector(...direction)};
  }
}

// Retrospective timing only. A movement alone cannot manufacture an event.
export function markDepartures(events, frames) {
  let cursor = 0;
  for (const event of events) {
    while (cursor < frames.length && frames[cursor].time < event.startMs) cursor++;
    if (event.gapMs || !frames[cursor]?.motion.fixation) continue;
    let onset = null;
    for (let i = cursor; i >= 0 && event.startMs - frames[i].time <= cfg.memoryMs; i--) {
      const f = frames[i];
      if (!f.motion.fixation || (i !== cursor && (f.kind !== "toward" ||
          frames[i+1].time - f.time > cfg.maxStepMs))) break;
      if (f.motion.fixation.departing) onset = f;
      else if (onset || f.motion.fixation.stable) break;
    }
    // After confirmation, trace through the adjoining outward movement.
    // Stop at compensation, missing data, or the last stable direction.
    if (onset) {
      for (let i = cursor - 1; i >= 0 && frames[i].time >= event.startMs - cfg.memoryMs; i--) {
        const f = frames[i];
        if (f.time >= onset.time) continue;
        const fix = f.motion.fixation;
        if (!fix || fix.stable || fix.outward < cfg.outwardDegSec ||
            f.kind !== "toward" || onset.time - f.time > cfg.maxStepMs ||
            !(f.motion.head?.speed >= cfg.headDegSec || f.motion.eyes?.speed >= cfg.eyeWidthsSec)) break;
        onset = f;
      }
      event.motionMs = onset.time;
      onset.motion.onset = true;
    }
  }
}


// Descriptive movement labels, never independent evidence for an event.
export function labelMotion(frames, samples) {
  let window=[];
  for (const [i,f] of frames.entries()) {
    const m=f.motion;
    if (!m.gazeVector || f.inferred) {
      window=[];
      m.pattern=f.reason==="blink" ? "blink" : "unavailable";
      continue;
    }
    const sample=samples[i];
    if (window.length && (sample[0]-window.at(-1)[0]>cfg.maxStepMs ||
        sample[0]<=window.at(-1)[0])) window=[];
    m.pattern="unclassified";
    const previous=window.at(-1);
    if (previous) {
      const speed=1000*norm(sample[1]-previous[1],sample[2]-previous[2])/(sample[0]-previous[0]);
      m.angularSpeed=speed;
      if (speed>=120) {
        m.pattern="rapid shift";
        window=[sample];
        continue;
      }
    }
    window.push(sample);
    while (window.length>1 && sample[0]-window[0][0]>cfg.fixationMs) window.shift();
    if (m.fixation?.stable) m.pattern="fixation candidate";
    if (window.length<4 || sample[0]-window[0][0]<120) continue;
    const net=norm(sample[1]-window[0][1],sample[2]-window[0][2]);
    let path=0;
    for (let j=1;j<window.length;j++) {
      path+=norm(window[j][1]-window[j-1][1],window[j][2]-window[j-1][2]);
    }
    if (net>=3 && net>=.8*path) m.pattern="smooth pursuit candidate";
  }
}

// Angular separation on the unit sphere, independent of yaw wrap and pitch.
function separation(a, b) {
  const dot = a[0]*b[0] + a[1]*b[1] + a[2]*b[2];
  return Math.acos(Math.max(-1, Math.min(1, dot))) * 180/Math.PI;
}

function measured(f) {
  const o = f?.obs;
  return Boolean(f?.motion.gazeVector && !f.inferred && f.kind !== "uncertain" &&
    f.raw !== "uncertain" && f.reason !== "blink" && o?.reason !== "subject_rejected" &&
    !["head_conflict", "conflict"].includes(o?.passes) &&
    (o?.eyes?.eyes_used === 2 || o?.candidateUsed === true) &&
    ["left", "right"].every(k => o[k]?.status === "ok" && o[k].opening >= .14 &&
      (!o.fitActive || o.mesh?.lids?.[k]?.visible >= .35)));
}

function contiguous(a,b) {
  return b.time > a.time && b.time - a.time <= cfg.maxStepMs &&
    a.obs.head?.source === b.obs.head?.source &&
    a.obs.fitActive === b.obs.fitActive;
}

// Socket offsets are in eye widths, positive up. Rotate each eye's displacement
// into camera axes and require both to agree with the test direction.
function irisesFollow(a,b,dx,dy) {
  const length = norm(dx,dy);
  if (!length || !a.obs.fitActive || !b.obs.fitActive) return false;
  const roll = (b.obs.head?.roll_deg ?? 0) * Math.PI/180;
  const x = (dx*Math.cos(roll) + dy*Math.sin(roll))/length;
  const y = (-dx*Math.sin(roll) + dy*Math.cos(roll))/length;
  return ["left","right"].every(k => {
    const u = a.obs.mesh.lids[k].iris, v = b.obs.mesh.lids[k].iris;
    if (!valid(u) || !valid(v)) return false;
    const du = v[0]-u[0], dv = v[1]-u[1];
    return du*x + dv*y >= Math.max(.03, .7*norm(du,dv));
  });
}

// Retrospective, descriptive labels only. Reset on uncertainty, synthetic
// vectors, closures, source changes and gaps. Preserve the original labels.
export function enhanceMotion(frames) {
  let window = [];
  for (const [i,f] of frames.entries()) {
    const m = f.motion;
    if (!measured(f) || (i && f.time <= frames[i-1].time)) {
      window = [];
      m.refined = f.reason === "blink" ? "blink" : "unavailable";
      continue;
    }
    m.refined = "unclassified";
    if (window.length && !contiguous(window.at(-1),f)) window = [];
    const prev = window.at(-1), next = frames[i+1];
    if (prev) {
      const a = prev.motion.gazeVector, b = m.gazeVector;
      const step = separation(a,b);
      if (step >= cfg.dispersionDeg && step*1000 >= 120*(f.time-prev.time)) {
        // A fast jump must persist into another measured sample. Never
        // call a one-frame spike or a large head turn a saccade.
        if (window.length >= 2 && measured(next) && contiguous(f,next) &&
            separation(window.at(-2).motion.gazeVector,a) < cfg.dispersionDeg &&
            separation(next.motion.gazeVector,b) < step*.5) {
          const h = prev.motion.headVector;
          const headShift = h && m.headVector && separation(h,m.headVector);
          m.refined = headShift != null && headShift < step*.5 &&
            irisesFollow(prev,next,b[0]-a[0],b[1]-a[1])
            ? "saccade candidate" : "rapid gaze shift";
        }
        window = [f];
        continue;
      }
    }
    window.push(f);
    while (window.length > 1 && f.time-window[1].time >= cfg.fixationMs) window.shift();
    const start = window[0], elapsed = f.time-start.time;
    if (elapsed < cfg.fixationMs || window.length < 4) continue;
    const first = start.motion.gazeVector;
    const net = separation(first,m.gazeVector);
    let path = 0, radius = 0;
    for (let j=1; j<window.length; j++) {
      const g = window[j].motion.gazeVector;
      path += separation(window[j-1].motion.gazeVector,g);
      radius = Math.max(radius, separation(first,g));
    }
    if (net >= 3 && net >= .8*path && net*1000 < 120*elapsed) {
      m.refined = "smooth pursuit candidate";
    } else if (radius <= cfg.dispersionDeg && net < 3) {
      const h = start.motion.headVector, end = m.headVector;
      const compensation = h && end && separation(h,end)*1000 >= cfg.headDegSec*elapsed &&
        irisesFollow(start,f,h[0]-end[0],h[1]-end[1]);
      m.refined = compensation ? "compensated fixation candidate" : "fixation candidate";
    }
  }
}
