import {timecode} from "./metrics.mjs";

export const explanations = {
  lid_obscured: "Both upper lids are still close to the iris centers. Return uncertain",
  partial_down: "Sustained downward shift with partial iris visibility and pixel support",
  socket_down: "Both irises shifted down in head coordinates with sustained lid or pixel evidence",
  model_conflict: "The original and independent eye directions conflict",
  visible_fixation: "Sustained toward angle with steady, visible irises",
  unconfirmed_return: "Re-engagement lacked stable binocular direction, sustained support or eye reopening",
  pixel_down: "Lowered lids and dark centers in both eyes support a downward shift",
  pixel_temporal: "Neighboring measurements and the temporal model agree through a brief angle tie",
  turn_agreement: "Both passes and head agree on a side turn despite different angles",
  head_conflict: "Forward and reverse head directions disagree",
  pass_conflict: "Forward and reverse directions disagree",
  pitch_tie: "Estimated toward from stable centered irises despite borderline upward pitch",
  open_pair: "Two open eyes near the calibrated boundary",
  blink: "Probable brief eyelid closure",
  elevation_conflict: "Lowered irises conflict with the near-camera angle",
  no_direction: "No direction measurement",
  subject_rejected: "Face jumped outside the subject track",
  no_pose: "No usable body pose",
  crop_rejected: "Head crop too small or inconsistent",
  no_profile_consensus: "No head angle accepted from the crop views",
  pose_profile: "Turn estimated from ears and nose",
  profile_consensus: "Crop views agree on head orientation",
  invalid_transform: "Face transform unavailable",
  steep_pose: "Steep head angle",
  eyes_unusable: "Neither eye passed the geometry checks",
  eyes_disagree: "Eye estimates disagree",
  binocular: "Two usable eyes",
  crop_binocular: "Two eyes from agreeing body-centered face crops",
  monocular: "One usable eye",
  eye_direction: "Eye and head direction",
  angle_boundary: "Direction near the decision boundary",
  angle_consensus: "Matching directions on both sides of a short angular tie",
  narrow_eyes: "Eyelid opening too small",
  binocular_margin: "Borderline two-eye estimate",
  downward_gradual: "Estimated onset from gradual lid lowering followed by sustained iris descent in both eyes",
  downward_sequence: "Estimated down from sustained iris shifts in both eyes and a head dip. Exact angle unavailable",
  downward_proxy: "Downward cue from both eyes. Angular vector withheld",
  profile_pending: "Head turn lacked sustained support",
  turn_bridge: "Inferred between same-side eye readings during a sustained head turn",
  profile_bridge: "Inferred between matching head turns",
  sustained_turn: "Sustained head turn",
  too_brief: "Evidence too brief",
  temporal_hold: "Holding the preceding state through a brief fluctuation",
};

const angle = v => Number.isFinite(v) ? v.toFixed(1) + "°" : "—";
const explain = key => explanations[key] || key;
const headLabels = {
  measured: "measured", redetected: "redetected", reverse: "recovered in reverse",
  crop: "from matching crops", body: "from body pose", inferred: "inferred in 3D",
  located: "located without an angle", missing: "unavailable", conflict: "conflict",
};
const eyeLabels = {
  ok: "usable", narrow: "opening too narrow", geometry: "iris or lid geometry rejected",
  small: "too small", off_frame: "outside frame", missing: "landmarks missing",
  unavailable: "unavailable",
};
const retryLabels = {
  accepted: "Full-frame retry accepted", no_face: "Full-frame retry found no face",
  invalid_transform: "Full-frame retry lacked a valid head transform",
  no_anchor: "Full-frame retry lacked a subject reference",
  subject_rejected: "Full-frame retry failed the subject check",
};
const cropLabels = {
  consistent: "Matching crop orientations", no_crop: "No suitable crop",
  no_face: "No face in the crop views", off_center: "Nose outside the crop center limit",
  invalid_transform: "Invalid head transform in the crop views",
  single_view: "Only one usable view, two required",
  yaw_spread: "Crop yaw spread exceeds 15°", pitch_spread: "Crop pitch spread exceeds 20°",
};
const passLabels = {
  crop_pair: "Binocular estimate from matching crop views",
  both: "Gaze from both passes", forward: "Gaze from forward pass", reverse: "Gaze from reverse pass",
  conflict: explanations.pass_conflict, head_conflict: explanations.head_conflict,
};

// Older tracks lack a recovery trace. Only describe evidence they actually contain.
export function trackingState(o) {
  const t = o?.tracking;
  const source = o?.head?.source;
  const inferred = o?.temporalHead || source === "temporal_3d";
  const conflict = o?.passes === "head_conflict" || o?.directionSource === "tracking_conflict";
  const head = conflict ? "conflict" : inferred ? "inferred" : t?.head ??
    (source === "profile_retry" ? "crop" : source === "pose_profile" ? "body" :
      o?.head ? "measured" : o?.body ? "located" : "missing");
  const gaze = conflict || o?.passes === "conflict" || o?.reason === "eyes_disagree" ? "conflict" :
    t?.gaze ?? (["monocular","binocular"].includes(o?.reason) ? o.reason : "unavailable");
  return {head, right:t?.right ?? o?.right?.status ?? "unavailable",
    left:t?.left ?? o?.left?.status ?? "unavailable", gaze};
}

function recoveryText(o) {
  const t = o?.tracking, crop = t?.crop, temporal = o?.temporal;
  const parts = [retryLabels[t?.full_frame]];
  if (crop) {
    parts.push(cropLabels[crop.reason], crop.usable + "/" + crop.attempts + " usable crop views");
    if (crop.yaws?.length) parts.push("Yaw " + crop.yaws.map(angle).join(", "));
    if (crop.pitches?.length) parts.push("Pitch " + crop.pitches.map(angle).join(", "));
    if (crop.off_center) parts.push(crop.off_center + " off center");
    if (crop.invalid_transform) parts.push(crop.invalid_transform + " invalid transforms");
    if (crop.no_face) parts.push(crop.no_face + " without a face");
  }
  if (temporal) parts.push("Head interpolated between " + timecode(temporal.before_ms) +
    " and " + timecode(temporal.after_ms) + " for display only");
  return parts.filter(Boolean).join(" · ");
}

const eyeInfo = eye => !eye ? "unavailable" : eye.status
  + (eye.opening == null ? "" : " (lid gap " + Math.round(eye.opening * 100) + "% of eye width)")
  + (eye.lid_error == null ? "" : " · lid fit error " + (eye.lid_error*eye.width_px).toFixed(2)
    + " px · iris center disagreement " + (eye.center_error*eye.width_px).toFixed(2) + " px");

export function frameText(frame) {
  if (!frame) return ["No time-aligned frame", "", "", ""];
  const head = frame.obs?.head ?? frame.obs?.temporalHead;
  const status = trackingState(frame.obs);
  const withheld = ["monocular","binocular"].includes(status.gaze) && !frame.motion?.gazeVector;
  const detail = frame.motion?.simulatedVector ? " (simulated direction only)" :
    withheld ? " (vector withheld)" : "";
  const tracking = ["Head " + (headLabels[status.head] ?? status.head),
    "Right eye " + (eyeLabels[status.right] ?? status.right), "Left eye " + (eyeLabels[status.left] ?? status.left),
    "Gaze " + status.gaze + detail].join(" · ");
  const first = [timecode(frame.time), explain(frame.decision),
    frame.awayReading ? "Both passes measured away on this frame. The event was too brief to confirm" : "",
    frame.turnLink === "single_view" ? "One crop agreed with both neighboring poses. Eye direction unavailable" :
      frame.turnLink === "bracketed" ? "Same-side gaze before and after a brief face tracking loss" : "",
    frame.lidDown ? "Iris descent and reduced upper margins support down" : "",
    frame.reason === frame.decision ? "" : explain(frame.reason),
    "offset " + angle(frame.offset), "filtered " + angle(frame.filtered)].filter(Boolean);
  const pass = passLabels[frame.obs?.passes];
  const measurement = explain(frame.obs?.reason);
  const second = [!first.includes(pass) && pass,
    !first.includes(measurement) && measurement !== pass && measurement,
    frame.obs?.crop_fit && "Crop refit", head?.source?.replaceAll("_", " "),
    "yaw " + angle(head?.yaw_deg), "pitch " + angle(head?.pitch_deg), "roll " + angle(head?.roll_deg),
    "Right eye " + eyeInfo(frame.obs?.right), "Left eye " + eyeInfo(frame.obs?.left)];
  return [first.join(" · "), second.filter(Boolean).join(" · "), tracking, recoveryText(frame.obs)];
}

const eyeKeys = ["status", "width_px", "opening", "horizontal", "vertical", "iris_y", "iris_diameter", "center_error", "lid_error"];
const bodyKeys = ["center_x", "center_y", "shoulder_span_px", "min_visibility",
  "nose_shift", "torso_px", "torso_roll_deg", "crop_basis"];

export const methodColumns=["eye_estimator","socket_down_active","camera_calibrated",
  "bias_yaw_deg","bias_pitch_deg","refined_motion_active","partial_down_active","gap_policy","lid_review_active","side_turns_active",
  "review_version","stabilization_active"];

export function methodValues(r) {
  return [r.estimator ?? "legacy", Boolean(r.socket), Boolean(r.cameraBias?.active),
    ...(r.cameraBias?.offset ?? [null,null]), Boolean(r.enhancedMotion), r.socket?.extended!=null, r.gapPolicy, Boolean(r.lids), Boolean(r.turns), r.reviewVersion, Boolean(r.stabilized)];
}

export function frameCsv(track, result, reference) {
  const headings = ["timecode", "time_ms", "end_ms", "reference", "downward_cue_active",
    "state", "decision", "instantaneous", "evidence", "support", "inferred", "measurement",
    "passes", "crop_fit", "forward_yaw", "forward_pitch", "reverse_yaw", "reverse_pitch",
    "yaw_deg", "pitch_deg", "offset_deg", "filtered_deg", "head_source",
    "head_yaw_deg", "head_pitch_deg", "head_roll_deg", "eyes_used",
    ...["right", "left"].flatMap(side => eyeKeys.map(key => side + "_" + key)),
    ...bodyKeys.map(key => "body_" + key),
    "head_x","head_y","head_z","gaze_x","gaze_y","gaze_z",
    "head_speed_deg_s","head_accel_deg_s2","eye_speed_widths_s","outward_deg_s",
    "dispersion_deg","stable_direction","departing","movement_onset","stable_binocular_toward","pitch_tie_active","simulated_down_x","simulated_down_y_up",
    "eye_fit_frame","verify_returns","motion_pattern","angular_speed_deg_s","ekf_sigma_deg","ekf_head_speed_deg_s",
    ...["right","left"].flatMap(s=>["ekf_speed_deg_s","upper_lid","lower_lid","upper_curvature","lower_curvature",
      "iris_visible_fraction","iris_socket_x","iris_socket_y"].map(k=>s+"_"+k)),
    "mesh_active","mesh_weight","mesh_error","mesh_yaw","mesh_pitch","right_ray_x","right_ray_y","right_ray_z",
    "left_ray_x","left_ray_y","left_ray_z","vergence_spans","ray_miss_spans",
    "fusion_active","pixel_weight","corrected_yaw","corrected_pitch","target_x","target_y","target_below",
    ...["left","right"].flatMap(s=>["x","y","quality"].map(k=>"pixel_"+s+"_"+k)),
    ...methodColumns,"direction_source","candidate_yaw","candidate_pitch","candidate_spread_deg",
    "candidate_used","model_delta_deg","socket_downshift_l","socket_downshift_r","refined_motion","prior_partial_evidence",
    "prior_lid_evidence","lid_down","left_upper_margin_ratio","left_lower_margin_ratio",
    "right_upper_margin_ratio","right_lower_margin_ratio",
    "tracking_head","tracking_right","tracking_left","tracking_gaze","full_frame_retry",
    "crop_status","crop_reason","crop_attempts","crop_usable","crop_off_center",
    "crop_invalid_transform","crop_no_face","crop_yaws_deg","crop_pitches_deg",
    "temporal_before_ms","temporal_after_ms","temporal_anchor_source","temporal_angle_deg",
    "temporal_yaw_deg","temporal_pitch_deg","temporal_roll_deg",
    "reverse_head_yaw_deg","turn_link","unconfirmed_away_reading",
    "head_reliability","eye_reliability","before_filter_head_yaw_deg","before_filter_head_pitch_deg",
    "before_filter_gaze_yaw_deg","before_filter_gaze_pitch_deg","final_gaze_yaw_deg","final_gaze_pitch_deg"];
  const rows = result.frames.map((f, index) => {
    const o = f.obs;
    const status = trackingState(o);
    const head = status.head === "inferred" ? null : o?.head;
    const inferred = o?.temporalHead ?? (status.head === "inferred" ? o?.head : null);
    const crop = o?.tracking?.crop, temporal = o?.temporal;
    const [, yaw, pitch] = track.gaze[index];
    return [timecode(f.time), f.time, f.end, reference, Boolean(result.baseline),
      f.kind, f.decision, f.raw, f.reason, f.support, f.inferred, o?.reason, o?.passes, o?.crop_fit,
      ...(o?.forward_direction ?? (o?.passes === "forward" ? [yaw, pitch] : [null, null])),
      ...(o?.backward_direction ?? [null, null]), yaw, pitch,
      f.offset, f.filtered, head?.source, head?.yaw_deg, head?.pitch_deg,
      head?.roll_deg, o?.eyes?.eyes_used ?? 0,
      ...[o?.right, o?.left].flatMap(eye => eyeKeys.map(key => eye?.[key])),
      ...bodyKeys.map(key => o?.body?.[key]),
      ...(f.motion.headVector ?? [null,null,null]), ...(f.motion.gazeVector ?? [null,null,null]),
      f.motion.head?.speed, f.motion.head?.acceleration, f.motion.eyes?.speed,
      f.motion.fixation?.outward, f.motion.fixation?.dispersion, f.motion.fixation?.stable,
      f.motion.fixation?.departing, Boolean(f.motion.onset), Boolean(f.focused),result.pitchTieActive,
      ...(f.motion.simulatedVector ?? [null,null]),
      Boolean(o?.fitActive),result.returnCheck,f.motion.pattern,f.motion.angularSpeed,o?.mesh?.sigma,o?.mesh?.headSpeed,
      ...["right","left"].flatMap(s=>{
        const lid=o?.mesh?.lids?.[s];
        return [o?.mesh?.[s+"Speed"],lid?.upper,lid?.lower,lid?.upperBend,lid?.lowerBend,
          lid?.visible,lid?.iris?.[0],lid?.iris?.[1]];
      }),
      Boolean(o?.meshActive),o?.meshWeight,o?.mesh?.error,
      ...(o?.mesh?.gaze ?? [null,null]),...(o?.mesh?.right ?? [null,null,null]),
      ...(o?.mesh?.left ?? [null,null,null]),o?.mesh?.vergence?.distance,o?.mesh?.vergence?.miss,
      Boolean(result.fusion),f.pixelWeight,
      f.fusedAngles?.[1] ?? o?.meshAngles?.[1],f.fusedAngles?.[2] ?? o?.meshAngles?.[2],...(o?.pixels?.target ?? [null,null]),f.targetAligned,
      ...["left","right"].flatMap(s=>["x","y","quality"].map(k=>o?.pixels?.[s]?.[k])),
      ...methodValues(result),o?.directionSource ?? (o?.meshWeight!=null ? "control" : yaw!=null ? "original" : "missing"),
      ...(o?.fitted?.candidate?.gaze ?? [null,null]),o?.fitted?.candidate?.spread,Boolean(o?.candidateUsed),
      o?.modelDelta,...(f.socket?.shift ?? [null,null]),f.motion.refined,f.partialReason,
      f.priorLidReason,Boolean(f.lidDown),...(f.lidRatios ?? [null,null,null,null]),
      status.head,status.right,status.left,status.gaze,o?.tracking?.full_frame,
      crop?.status,crop?.reason,crop?.attempts,crop?.usable,crop?.off_center,crop?.invalid_transform,
      crop?.no_face,JSON.stringify(crop?.yaws),JSON.stringify(crop?.pitches),
      temporal?.before_ms,temporal?.after_ms,temporal?.anchor_source,temporal?.angle_deg,
      inferred?.yaw_deg,inferred?.pitch_deg,inferred?.roll_deg,
      o?.reverse_yaw,f.turnLink,Boolean(f.awayReading),
      o?.reliability?.head,o?.reliability?.eyes,o?.rawHead?.yaw_deg,o?.rawHead?.pitch_deg,
      f.preFilter?.[1],f.preFilter?.[2],f.fusedAngles?.[1],f.fusedAngles?.[2]];
  });
  return [headings, rows];
}

export function runCsv(summary) {
  const {timingsSeconds, limbs, sceneRun, ...values} = summary;
  const rows = [];
  function flatten(metric, value) {
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) flatten(metric + "." + k, v);
    } else rows.push([metric, value]);
  }
  for (const [k, v] of Object.entries(values)) flatten(k, v);
  for (const [key, stage] of [["arms", limbs], ["research", sceneRun]]) {
    for (const k of ["backend", "device", "elapsedSeconds", "gpuFallback", "performance", "providers"]) {
      if (stage?.[k] != null) flatten(key + "." + k, stage[k]);
    }
  }
  return [["metric", "value"], [...rows,
    ...Object.entries(timingsSeconds ?? {}).map(([name, seconds]) => [name + "_seconds", seconds])]];
}

export function comparisonCsv(scores, reference, downward, recover = true, pitchTie = false, fusion = false, mesh = false, fit = false, verify = false, result = {}, intervals = []) {
  return [["gaze_reference", "downward_cue_active", "include_recovered", "tolerance_ms", "status", "expected_ms",
    "detected_ms", "signed_error_ms", "tp", "fp", "fn", "precision", "recall", "f1", "mae_ms", "pitch_tie_active", "fusion_active", "mesh_active", "eye_fit_active", "verify_returns", "event_type", "excluded_camera_windows_ms", ...methodColumns,
    "expected_end_ms","detected_end_ms","end_error_ms","interval_iou","end_mae_ms","mean_iou","excluded_events","excluded_references"],
    scores.flatMap(s => s.rows.map(row => [reference, downward, recover, s.toleranceMs, row.status,
      row.expectedMs, row.detectedMs, row.errorMs, s.tp, s.fp, s.fn, s.precision, s.recall, s.f1, s.maeMs, pitchTie, fusion, mesh, fit, verify,
      s.target ?? "away",JSON.stringify(intervals),...methodValues(result),
      row.expectedEndMs,row.detectedEndMs,row.endErrorMs,row.iou,s.endMaeMs,s.meanIou,s.excludedEvents,s.excludedReferences]))];
}
