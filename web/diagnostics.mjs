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
  no_profile_consensus: "No agreement across profile views",
  pose_profile: "Turn estimated from ears and nose",
  profile_consensus: "Profile views agree",
  invalid_transform: "Face transform unavailable",
  steep_pose: "Steep head angle",
  eyes_unusable: "Neither eye passed the geometry checks",
  eyes_disagree: "Eye estimates disagree",
  binocular: "Two usable eyes",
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
const eyeInfo = eye => !eye ? "unavailable" : eye.status
  + (eye.opening == null ? "" : " (" + Math.round(eye.opening * 100) + "% open relative to width)")
  + (eye.lid_error == null ? "" : " · lid fit error " + (eye.lid_error*eye.width_px).toFixed(2)
    + " px · iris center disagreement " + (eye.center_error*eye.width_px).toFixed(2) + " px");

export function frameText(frame) {
  if (!frame) return ["No time-aligned frame", ""];
  const head = frame.obs?.head;
  const first = [timecode(frame.time), explain(frame.decision),
    frame.lidDown ? "Iris descent and reduced upper margins support down" : "",
    frame.reason === frame.decision ? "" : explain(frame.reason),
    "offset " + angle(frame.offset), "filtered " + angle(frame.filtered)].filter(Boolean);
  const second = [frame.obs?.passes && "Tracking " + frame.obs.passes,
    frame.obs?.crop_fit && "Crop refit", explain(frame.obs?.reason), head?.source?.replaceAll("_", " "),
    "yaw " + angle(head?.yaw_deg), "pitch " + angle(head?.pitch_deg), "roll " + angle(head?.roll_deg),
    "Right eye " + eyeInfo(frame.obs?.right), "Left eye " + eyeInfo(frame.obs?.left)];
  return [first.join(" · "), second.filter(Boolean).join(" · ")];
}

const eyeKeys = ["status", "width_px", "opening", "horizontal", "vertical", "iris_y", "iris_diameter", "center_error", "lid_error"];
const bodyKeys = ["center_x", "center_y", "shoulder_span_px", "min_visibility",
  "nose_shift", "torso_px", "torso_roll_deg", "crop_basis"];

export const methodColumns=["eye_estimator","socket_down_active","camera_calibrated",
  "bias_yaw_deg","bias_pitch_deg","refined_motion_active","partial_down_active","gap_policy","lid_review_active","side_turns_active"];

export function methodValues(r) {
  return [r.estimator ?? "legacy", Boolean(r.socket), Boolean(r.cameraBias?.active),
    ...(r.cameraBias?.offset ?? [null,null]), Boolean(r.enhancedMotion), r.socket?.extended!=null, r.gapPolicy, Boolean(r.lids), Boolean(r.turns)];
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
    "right_upper_margin_ratio","right_lower_margin_ratio"];
  const rows = result.frames.map((f, index) => {
    const o = f.obs;
    const head = o?.head;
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
      f.priorLidReason,Boolean(f.lidDown),...(f.lidRatios ?? [null,null,null,null])];
  });
  return [headings, rows];
}

export function runCsv(summary) {
  const {timingsSeconds, ...values} = summary;
  return [["metric", "value"], [...Object.entries(values),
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
