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
    const down = ["pixel_down","downward_proxy","downward_sequence","downward_gradual"].includes(f.reason);
    const usable = !conflict && !down && f.offset != null &&
      !["blink","narrow_eyes","elevation_conflict"].includes(f.reason);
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
