// Two independent lists. No matching window, edits to the detector, or scoring here.
import {measuredEvents} from "./clinical.mjs";
import {timecode} from "./metrics.mjs";

export const measures = ["gaze", "away", "smile", "au12", "au6", "reach", "gesture"];
const extras = ["caregiverReach", "synchrony", "smileReview"];
const labels = ["Visible", "Likely", "Unclear", "Absent"];
const secondsToMs = n => Math.round(n * 1000);
const byTime = (a,b) => a.startMs - b.startMs || (a.endMs ?? a.startMs) - (b.endMs ?? b.startMs);

export function readVisual(data, projectId, durationMs, frameCount) {
  if (data?.id !== "gaze-visual-annotations" || data.version !== "1.0" || !Array.isArray(data.videos))
    throw new Error("Choose the AI visual annotations JSON (version 1.0).");
  const matches = data.videos.filter(v => v?.sha256 === projectId);
  if (!/^[a-f0-9]{64}$/.test(projectId) || matches.length !== 1)
    throw new Error("There is no unique match for this video. Check the original recording and annotation file.");
  const v = matches[0];
  if (!Number.isFinite(v.duration_s) || v.duration_s <= 0 || v.source_frame_count !== frameCount ||
      !Number.isFinite(durationMs) || Math.abs(secondsToMs(v.duration_s) - durationMs) > 150)
    throw new Error("The duration or frame count differs. Open the original clip and finish analysis.");
  if (!Array.isArray(v.observations) || !v.reference ||
      !measures.every(k => v.reference[k] === null || Array.isArray(v.reference[k])))
    throw new Error("The annotation file is missing observations or coverage.");
  const ids = new Set();
  const records = v.observations.map((row, index) => {
    if (!row || !measures.includes(row.measure) || !labels.includes(row.status) ||
        typeof row.id !== "string" || !row.id.trim() || ids.has(row.id) ||
        row.positive !== ["Visible","Likely"].includes(row.status) ||
        !Number.isFinite(row.start_s) || row.start_s < 0 || row.start_s >= v.duration_s ||
        (row.end_s !== null && (!Number.isFinite(row.end_s) || row.end_s > v.duration_s ||
          secondsToMs(row.end_s) <= secondsToMs(row.start_s))))
      throw new Error("Invalid or repeated AI observation at row " + (index+1) + ".");
    ids.add(row.id);
    return {key:row.measure, startMs:secondsToMs(row.start_s),
      endMs:row.end_s === null ? null : secondsToMs(row.end_s),
      status:row.status, original:row.id, note:typeof row.observation === "string" ? row.observation : ""};
  });
  // An incomplete export must not quietly turn positive reference entries into blanks.
  for (const key of measures) {
    const positive = records.filter(e=>e.key===key && ["Visible","Likely"].includes(e.status)).sort(byTime);
    const ref = v.reference[key] ?? [];
    if (positive.length !== ref.length || positive.some((e,i) => {
      const pair = ref[i];
      return !Array.isArray(pair) || !Number.isFinite(pair[0]) || secondsToMs(pair[0]) !== e.startMs ||
        (pair[1] === null ? e.endMs !== null : !Number.isFinite(pair[1]) || secondsToMs(pair[1]) !== e.endMs);
    })) throw new Error("The observations and the reference list disagree. Check the AI file.");
  }
  return {projectId, durationMs, frameCount, records,
    coverage:Object.fromEntries(measures.map(k=>[k,v.reference[k] !== null]))};
}

function numbered(records, source) {
  return records.slice().sort(byTime).map((event,i) =>
    ({...event, source, id:source + String(i+1).padStart(2,"0")}));
}

export function compareAnnotations(visual, review, departures, language="he") {
  const keys = [...measures, ...extras.filter(key => review.events[key]?.length)];
  const ai = numbered(visual.records, "A");
  const program = numbered(keys.flatMap(key => {
    const events = key === "away" ? departures : review.events[key];
    const samples = measuredEvents(review, key);
    return (events ?? []).map(event => {
      const {startMs,endMs,peakMs,observedStartMs,observedEndMs,unobservedMs,inferredMs} = event;
      const measured = samples?.filter(s=>s.startMs < endMs && s.endMs > startMs);
      const {gapStartMs,gapEndMs}=event;
      return {key,startMs,endMs,peakMs,observedStartMs,observedEndMs,unobservedMs,inferredMs,measured,gapStartMs,gapEndMs,
        status: key === "smileReview" ? "Possible" : "Marked"};
    });
  }), "P");
  const lanes = keys.map(key=>({
    key, ai:ai.filter(e=>e.key===key), program:program.filter(e=>e.key===key),
    aiScored:!!visual.coverage[key], programScored:!!review.coverage[key==="away" ? "gaze" : key],
  }));
  return {projectId:visual.projectId, language, lanes, ai, program,
    records:[...ai,...program].sort(byTime), durationMs:visual.durationMs};
}

// Use the presentation interval of the actual frame for instants and sub-frame
// markers. A recent caption keeps short items legible without extending them.
export function cellAt(events, scored, ms, nextMs) {
  const items = [];
  let recent = null;
  for (const e of events) {
    if (e.startMs >= nextMs) break;
    const end = e.endMs ?? e.startMs;
    if (e.startMs > ms && end > nextMs) continue;
    if (e.endMs === null ? e.startMs >= ms : end > ms) {
      let status = e.status;
      if (ms >= e.gapStartMs && ms < e.gapEndMs) status = "Gap";
      else if ((e.observedStartMs!=null && ms < e.observedStartMs) ||
               (e.observedEndMs!=null && ms >= e.observedEndMs)) status = "Estimate";
      else if (e.measured && !e.measured.some(s=>s.startMs <= Math.max(ms,e.startMs) && s.endMs > ms)) status = "Gap";
      else if (e.inferredMs) status = "Estimate";
      items.push({event:e, status, instant:e.endMs===null});
    } else if (ms-end<1800 && (!recent || end>(recent.endMs??recent.startMs))) recent=e;
  }
  if (items.length) return items;
  if (recent) return [{event:recent,status:recent.endMs===null ? recent.status : "Ended",
    instant:recent.endMs===null, recent:true}];
  return [{status:scored ? "Blank" : "Unscored"}];
}

export const copy = {
  en: {
    title:"Annotation review", A:"AI visual review", P:"Program", behavior:"Behavior",
    gaze:"Toward camera", away:"Looks away", smile:"Smile", au12:"Lip corners lift",
    au6:"Cheeks lift", reach:"Reaching", gesture:"Hand gesture", caregiverReach:"To caregiver",
    synchrony:"Cheeks + lips", smileReview:"Possible smile",
    Visible:"Visible", Likely:"Likely", Unclear:"Unclear", Absent:"None seen", Marked:"Detected",
    Possible:"Possible", Blank:"No mark", Unscored:"Unassessed", Gap:"Tracking gap",
    Estimate:"Estimated", Ended:"Ended", instant:"At", earlier:"Earlier",
    footer:"Pause on an ID. Mark agree, disagree or unsure on the sheet.",
    guide:"How to review", steps:["Read both columns at the same time.",
      "Check each ID on the separate sheet.", "Add missed events and corrected times."],
    timing:"Times start at the beginning of the video.",
    headers:["Clip","ID","Source","Behavior","Finding","Start (s)","End (s)","Peak (s)",
      "Agree / Disagree / Unsure","Correct start (s)","Correct end (s)","Notes","Original ID",
      "AI observation","Measured from (s)","Measured until (s)","Unobserved (s)","Estimated (s)"],
    shortAI:"AI review", start:"Start", end:"End",
  },
  he: {
    title:"בדיקת סימונים", A:"סקירה חזותית של הבינה המלאכותית", P:"התוכנה", behavior:"התנהגות",
    gaze:"מבט למצלמה", away:"הסטת מבט", smile:"חיוך", au12:"הרמת זוויות הפה",
    au6:"הרמת לחיים", reach:"הושטת יד", gesture:"מחוות יד", caregiverReach:"הושטת יד למטפל",
    synchrony:"לחיים ופה יחד", smileReview:"חיוך אפשרי",
    Visible:"נראה בבירור", Likely:"סביר", Unclear:"לא ברור", Absent:"לא נצפה", Marked:"זוהה",
    Possible:"אפשרי", Blank:"אין סימון", Unscored:"לא נבדק", Gap:"חסר מעקב",
    Estimate:"הערכה", Ended:"הסתיים", instant:"ברגע", earlier:"קודם",
    footer:"עצרי ליד כל מספר וסמני בטבלה אם את מסכימה, לא מסכימה או לא בטוחה.",
    guide:"איך בודקים את הסרטון?", steps:["השווי בין שתי העמודות בכל רגע.",
      "סמני בטבלה החלטה לכל מספר.", "הוסיפי אירועים חסרים ותיקוני זמנים."],
    timing:"כל הזמנים נמדדים מתחילת הסרטון.",
    headers:["סרטון","מספר","מקור","התנהגות","ממצא","התחלה בשניות","סיום בשניות","שיא בשניות",
      "מסכימה / לא מסכימה / לא בטוחה","התחלה מתוקנת בשניות","סיום מתוקן בשניות","הערות","מספר מקורי",
      "הערת הסקירה המקורית","תחילת מדידה בשניות","סיום מדידה בשניות","זמן ללא תצפית בשניות","זמן מוערך בשניות"],
    shortAI:"בינה מלאכותית", start:"התחלה", end:"סיום",
  },
};

export function reviewSheet(comparison) {
  const t = copy[comparison.language];
  const clip = "V-" + comparison.projectId.slice(0,8);
  const seconds = n => n == null ? "" : (n/1000).toFixed(3);
  const rows = comparison.records.map(e=>[clip,e.id,e.source==="A"?t.shortAI:t.P,t[e.key],t[e.status],
    seconds(e.startMs),seconds(e.endMs),seconds(e.peakMs),"","","","",e.original,e.note,
    seconds(e.observedStartMs),seconds(e.observedEndMs),seconds(e.unobservedMs),seconds(e.inferredMs)]);
  return {language:comparison.language,headers:t.headers,rows};
}

export function eventTime(e) {
  return timecode(e.startMs) + (e.endMs == null ? "" : " – " + timecode(e.endMs));
}
