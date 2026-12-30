# Gaze Review 0.3.9 · Clinician review

**Annotation conflicts.** Compatible indicators can coincide. Exact timing across sources keeps every source ID in one reviewed event. Even a 1 ms timing disagreement between overlapping annotations of the same indicator requires review. [How to resolve conflicts](CLINICIAN.md#resolving-overlaps).

**Save protection.** See [Backup and recovery](RECOVERY.md) for verified SQLite generations, encrypted browser retries, second-drive setup and offline recovery.

**Review before using examples.** The Hebrew editor asks for a reason when the reviewer rejects a prediction. Only an explicit finding that the event never happened can create a negative example. The reviewer must address every suggestion, [resolve overlaps](CLINICIAN.md#resolving-overlaps) and clear contradictory decisions before finishing.

Only active, finished primary clinician reviews supply the three private exports in `%LOCALAPPDATA%\Gaze Review\clinician`. Use `validated-markers.json` for positive events, `validated-negatives.json` for confirmed false positives and `validated-corrections.json` for linked edits. See [rejection reasons](CLINICIAN.md#rejection-reasons) and [export details](CLINICIAN.md#saved-results-and-recovery). The detector stays unchanged until a separate training or development step uses these examples.

**Add all demos in one pass.** Start **Run-Gaze-Review.cmd** and choose **Batch queue** in the top bar. Load the combined AI annotations JSON once. Use **Find originals** or **Choose folder** for missing recordings. Check the selected demos and click **Add all missing**. Existing and withdrawn entries are protected. See [batch queue instructions](CLINICIAN.md#batch-queue).

For team review, choose **10** in **Start-Clinician.cmd** to set up Google accounts locally, then **11** for a private owner-only rehearsal. The supervisor and owner can review every assigned video independently and explicitly edit another review. See [team permissions and testing](CLINICIAN.md#team-review).

For a meeting, double-click **Start-Local-Demo.cmd**. It opens the Hebrew editor with a generated 20-second clip. For a Google login rehearsal, double-click **Start-Google-Test.cmd**. It uses a temporary account assignment and temporary data. Both shortcuts leave the real review queue untouched. See the [Google setup and demo checklist](CLINICIAN.md#rehearse-google-sign-in).

Open **Start-Clinician.cmd** and choose **1** to try the Hebrew browser editor. Use **Run-Gaze-Review.cmd** to analyze original recordings and assign them with **Add to clinician queue**. Follow [setup, remote access and live file details](CLINICIAN.md) before enabling external access.

The detector retains v0.2.31 timing rules and the original MP4 and Excel exports. The additional review service uses a separate loopback port and private storage. The host confirms the selected recordings before assignment. No online service starts automatically.

Side-view analysis now processes independent face model calls concurrently and retains the ordered tracking decisions. Use **Compare side-view GPU** to time the local hardware on the same recording and compare the results without changing the review.

## Upgrade from a previous local clinician installation

Wait for confirmed saves, stop the dedicated Funnel, and close the clinician server and analysis app. Preserve a private offline copy of the clinician data directory. From your existing working project folder, use PowerShell to create a separate checkout.

```powershell
git fetch origin gaze-v0.3.9-clinician:refs/remotes/origin/gaze-v0.3.9-clinician
if ($LASTEXITCODE -ne 0) { throw "Fetch failed" }
git worktree add --track -b gaze-v0.3.9-clinician ..\Gaze-Review-0.3.9 origin/gaze-v0.3.9-clinician
if ($LASTEXITCODE -ne 0) { throw "Worktree creation failed" }
..\Gaze-Review-0.3.9\Use-Existing-Setup.cmd
```

The helper links existing environments and models, then launches the analysis app. Keep the old project folder. Both versions share the default data directory, so use only one release at a time. Run **Start-Clinician.cmd** from the new worktree. Rehearse with option **1**, then check the real queue locally with option **3** before enabling remote access with option **5**. Stop each service before starting the next. See [Backup and recovery](RECOVERY.md) for details.

# Gaze Review v0.2.31 · Annotation review

This branch adds a clinician review export to the v0.2.31 detector. It keeps two independent lists of findings with their original times. It does not align them to the nearest event, apply the ±500 ms scoring rule or feed annotations back into detection.

## Preparing a review

1. Start `Run-Gaze-Review.cmd` and open the original recording. You can load the AI file as soon as the recording opens. The comparison and queue need **Near camera** and completed analysis. See [the arm and side-view checks](CLINICIAN.md#arm-and-side-view-checks) for the full expression pass.
2. In **Compare annotations**, choose Hebrew (default) or English. Click **Load AI annotations** and select the visual annotations JSON, version 1.0. The same file can contain many recordings. The app checks the original file's SHA-256, frame count and duration. Renaming the clip is fine. Editing or re-encoding it requires a new matching reference.
3. Open **Review each finding** to jump to a timestamp. Use **Export review MP4** to save the full comparison. The regular **Export MP4** button still creates the technical overlay.
4. After the export succeeds, click **Save Excel response sheet**. Save the video and its sheet together before clearing the reference or changing clips. The sheet uses the findings and language of the last successful review export, even if settings have since changed. Re-export both files after changing the analysis.

The reviewer needs only the MP4 and Excel workbook. Keep both private. A short clip code appears in both files. The app reads the chosen JSON in the browser. The local encoder receives image patches and the local workbook writer receives the rows for the selected recording. Neither export changes the source files. This feature uses the existing analysis setup and openpyxl dependency.

## Reviewing the recording

**A** identifies observations from the saved AI visual review. **P** identifies findings from the program. Pause at a number and find that row in the workbook. Judge each source separately, even when both point to the same movement. Choose **Agree**, **Disagree** or **Unsure**. If the behavior is right and only the time is wrong, choose **Agree** and enter corrected times in seconds from the beginning. Use **Missed events** to add something neither source marked. Leave the end blank for a single moment.

The video shows the entire upright picture with a comparison panel beside it. Times are minutes, seconds and thousandths of a second. A single timestamp marks a moment. An **Ended** or **Earlier** caption stays dimmed for up to 1.8 seconds to help catch brief findings. It does not extend the recorded event. Estimated boundaries and gaps in tracked events are labeled separately.

The main rows cover looking toward the camera, looking away, smiles including partial smiles, lip-corner lifts, cheek lifts, reaching and gestures. The program's look-away rows come from recorded departures. A gap between looks is insufficient. When present, caregiver-directed reaches, simultaneous cheek and lip movement and possible smile signals also appear as separate detail rows. These may describe the same movement as another row. Do not add them to the totals. Reach peaks are in the workbook. Expand the grouped columns for original observation IDs, notes and timing details.

**No mark** means there is no entry at that time. **Unassessed** means that source has no scored coverage for that behavior. **None seen** is an explicit visual observation. **Unclear** is a request for judgment. The AI file contains provisional reviews of sampled frames. Neither source establishes intent, eye contact or a diagnosis.

## Adding future recordings

Use the `gaze-visual-annotations` v1.0 JSON schema. Each video needs its original `sha256`, `duration_s`, `source_frame_count`, `reference` and `observations`. Use keys `gaze`, `away`, `smile`, `au12`, `au6`, `reach` and `gesture`. Each observation has a unique `id`, `measure`, `start_s`, `end_s` (null for an instant), `status`, boolean `positive` and optional `observation` note. Only `Visible` and `Likely` are positive. Keep `Unclear` and `Absent` rows for review. Each reference value is null for unscored, an empty list for explicit absence, or a chronological list of positive [start, end] pairs in seconds. The importer checks that positive rows and reference pairs agree. Keep source JSON, videos and completed sheets outside version control.

## Changes in v0.2.31

**Cheek raises (AU6).** The review keeps two cheek raises separate when the tracking gap exceeds both measured parts or the second model drops out repeatedly. A continuous mouth pull can still count once if it passes the existing independent mouth checks. During release, weak PyAFAR scores need continuing local cheek movement. A near-complete rise interrupted by a brief blink can move the estimated onset earlier when the same face has strong AU6 readings during and after the blink. Only confirmed samples count toward duration and mouth/cheek overlap.

**Arm timing.** Gesture onset follows sustained wrist movement relative to the shoulder for up to 750 ms before confirmation. If a pose reach ends while the wrist is still moving outward, the review can move the peak to a stronger, sustained extension after up to 300 ms of lost tracking. The recovered peak is a measured frame. The player and MP4 omit the reach label during the gap.

**Using the update.** Reopen a saved review to apply the new timing rules to its tracks. No model downloads are needed. The interval CSV adds `observed_start_ms` for estimated cheek onsets and `gap_start_ms` and `gap_end_ms` for recovered reaches. The event comparison still uses ±500 ms. These estimates are intended for review.

## Changes in v0.2.30

**All smiles** counts sustained lip-corner pulls, simultaneous mouth and cheek activity, sustained joint rises and qualifying side-view candidates. A cheek movement alone cannot start a smile. Overlapping signals count once. The interval table and CSV identify the evidence. A counted expression does not establish intent or a social target.

The player, MP4, command-line review and clinical reports share this count. Missing measurements contribute no duration. The original combined measure remains available under **AU12 + AU6 overlap**. Candidate signals and component counts are separate breakdowns and can overlap. Do not add them to the overall total.

The smile comparison shows the project’s ±500 ms boundary score and a separate score for any measured overlap. Both use one-to-one matching. A tracking gap alone cannot earn a match. The overlap score can credit a short fragment of a long smile. Check the time IoU and measured duration before interpreting it. Manually supplied labels never influence detection.

Reopen a saved project to recompute the totals from its tracks. No new weights are needed. Summary CSV fields `overall_smiles`, `overall_smile_ms` and `overall_smile_valid_ms` report the new rule. The previous combined columns keep their original meaning. If mouth and profile passes both provide only aggregate coverage, the larger valid duration gives a conservative coverage estimate.

## Changes in v0.2.29

The movement review includes sustained hand lifts and reaches with a lean. When independent PyAFAR evidence supports continuity during a tracking loss, lip-corner fragments can share one count. The gap stays out of measured duration. Older movement tracks refresh automatically.

## Changes in v0.2.28

**Automatic infant focus.** A short pose check looks for a reclined infant and a larger person on a consistent side. The face, expression and arm workers share the selected regions through the temporary frame cache. Without the cache each worker runs the same check. When the scene does not qualify, the existing full-frame path remains active. This is a spatial check and can lose a child who moves out of the initial area. Verify the selected boxes in the model and arm panels. You can still choose a camera target or mark both people manually.

**Facial detail.** The side-view pass retries missing readings with tighter and motion-stabilized head crops and local contrast adjustment. The first readable view wins. Rotations and contrast variants never supply independent votes. The player and MP4 can show time-limited profile dots in the original image coordinates. These points do not supply gaze vectors. PyAFAR retries and usable profile time are reported separately. The model CSV records a successful contrast retry. Profile candidates need human review. As of v0.2.30 they count toward All smiles.

**Gaze and reach.** Gaze-LLE uses the full frame and requires a detected caregiver in visible-caregiver mode. The fixed camera timeline and possible caregiver looks remain separate. For an arm emerging already extended, the software checks the local image motion before and after extension, compensates for common camera motion and requires a separately tracked caregiver. These are movement candidates for review. The software cannot determine intent or physical contact.

Older face and arm tracks refresh automatically. A first review may take longer for a side-view recording. The event matching tolerance remains ±500 ms. No new model downloads are required for an existing v0.2.27 installation.

## Changes in v0.2.27

PyAFAR expression assistance can follow the same recorded face across changes in gaze reference and camera calibration. For a visible caregiver, the primary face track must also put the nose inside the expanded infant box at the matching timestamp. Only compatible measurements are used. A moving caregiver's predicted looks stay separate from fixed-target gaze.

For a calibrated side view, the profile pass checks additional rotations when the first three views are unclear or show possible mouth movement. Previously saved profile results refresh without repeating pose inference. These candidates remain separate from confirmed smiles. The sample CSV still includes diagnostic votes.

## Changes in v0.2.26

Two cheek detections separated by tracking loss can count as one event when PyAFAR supports continuity. Each side needs two strong readings. Intermediate face boxes must overlap successively, with repeated positive AU6 evidence and at most one missing sample at a time. A measured release, conflicting identity or a gap longer than 1.5 seconds prevents grouping. No gap contributes to measured cheek time, confirmed smiles or overlap. The interval CSV reports the unobserved time.

Automatic analysis refreshes older mesh-only measurements once. It retains saved gaze predictions only when timestamps and face locations match. If the full worker fails, the app retries PyAFAR alone and reports reduced assistance.

## Changes in v0.2.25

Opening a recording starts the installed model worker alongside face and arm tracking. Each has a progress indicator. The review, counters and MP4 use the same evidence. Export waits for all active measurements. A missing research setup leaves standard review available.

The model worker prefers PyAFAR infant mesh alignment. When the mesh is missing or cannot be registered, a single detected face can supply a box alignment. Multiple faces in the search region or a disagreement about the tracked person leave that expression sample unknown. The original Infant AFAR ONNX option has been retired. YuNet, MobileGaze and LibreFace still use ONNX.

Compatible saved PyAFAR passes are reused. Saved caregiver regions are reused for visible-caregiver videos.

## Changes in v0.2.24

Probe NVENC before consuming overlays, retain libx264 fallback and reuse matching completed frame blocks during MP4 export. GAZE_NVENC=0 selects software. GAZE_NVENC=1 requests a probe even without nvidia-smi. Added a local benchmark for fresh reviews.

## Running a local benchmark

Run `.venv\Scripts\python.exe tools\benchmark_pipeline.py --research "path\clip.mp4"` from the checkout. Omit `--research` for face and arms alone. Pass more filenames to process them in order. Each run uses its own temporary review, forces fresh inference, waits for every requested worker and prints JSON with wall time, device choices and load. Load counters can include other processes. Model provider order alone does not guarantee every operation ran on a GPU.

On Windows the default overflow folder is the system temporary directory. For another local SSD, point `GAZE_CACHE_DIR` at an existing private directory. The cache contains decoded pixels until the last reader closes and the idle timer expires. A forced process exit can leave temporary files. Run with `GAZE_FRAME_CACHE=0` to disable storage. Set `GAZE_DEVICE=cpu` to disable GPU selection. Use a fresh analysis when changing settings. A saved review can bypass inference.

## Changes in v0.2.23

Transfer repeated summary, badge, timeline and playhead images once per MP4 export. Cache up to 64 validated PNGs locally while keeping moving landmarks live.

## Changes in v0.2.22

Evaluate the same face and pose models with the native MediaPipe GPU delegate in an isolated worker. Run python native_tasks.py to probe. GAZE_NATIVE_GPU=1 tries native before WebGL and CPU. A delegate request alone does not prove hardware execution.

## Changes in v0.2.21

Batch independent Gaze-LLE and DINOv2 inputs within the scheduled CUDA budget. Keep CPU, fixed-shape ONNX and temporal trackers sequential. GAZE_BATCH=1 requests single-image inference.

## Changes in v0.2.20

Select CUDA ONNX Runtime for MobileGaze, LibreFace and installed infant AU models. Report active providers, timings and YuNet capabilities. Re-run Setup-Research-Models.cmd to select the GPU wheel. GAZE_ORT_CUDA=0 keeps CPU ONNX.

## Changes in v0.2.19

Add opt-in NVDEC to the shared decoder with a first-frame pixel, orientation and timestamp check. Set GAZE_NVDEC=1 to try it. CPU mode and rejected streams use software.

## Changes in v0.2.18

Bundle forward WebGL face misses and pose in one exchange. Reverse tracking and anchored retries keep their original order. Set GAZE_BUNDLE_POSE=0 for separate requests.

## Changes in v0.2.17

Apply worker thread budgets, reuse arm color buffers and skip pixel conversion outside the existing sampling windows.

## Changes in v0.2.16

Schedule isolated workers with a shared thread budget and GPU admission checks. Stop analysis cancels active inference without committing partial tracks.

## Changes in v0.2.15

Size the cache by free RAM, up to 24 GiB. Spill to private temporary mappings, keeping 1 GiB free. Set GAZE_RAM_MIB, GAZE_DISK_MIB, GAZE_CACHE_DIR or GAZE_CACHE_TTL (idle seconds). GAZE_FRAME_CACHE=0 keeps the original streaming path.

## Changes in v0.2.14

Share immutable decoded frames between workers. Use original timestamps and reverse index access, with streaming fallback for clips over the memory budget.

## Changes in v0.2.13

Report process tree CPU, threads, memory, disk rates and NVIDIA video engines. Export nested counters as individual CSV rows.

## Changes in v0.2.12

Near camera assistance requires two strong Gaze-LLE samples before challenging a look. A weaker target can continue a challenge if the next adjacent sample is strong or MobileGaze independently indicates a turn away. A gap or missing target stops the extension. The developer replay can still compare against the unassisted measurements.

## Changes in v0.2.11

The player, review, CLI and MP4 share the same analysis of saved shoulder, elbow and wrist positions. A synchronized extension in both arms can add one possible reach. It does not establish target identity. A stable side-view track keeps its specialized movement analysis. The gesture detector now groups repeated bends, checks the trajectory around raised-hand movements and separates the final reach. Both passes use display pixels and observed timestamps. Coverage for the original pose measurements and projected arm chains is reported separately.

## Changes in v0.2.10

For a stable side-on head region, the local movement pass checks a head crop at 10 Hz using up to seven rotations. The first open refreshes older tracks with side-view motion evidence. If both facial regions cannot be scored jointly, repeated mouth and eye cues across multiple rotations appear as **Smile candidates**. They count toward All smiles while AU6 remains unverified.

The standard mouth detector timestamps the strong part of the rise and withholds weak, short pulls cut off by tracking loss. The optional camera comparison can follow a confirmed mouth or cheek action through its release. It requires two strong samples from the selected infant model, continuous measurements and continued model support. Turn the assistance checkbox off for the standard path. The clinical interval CSV identifies assisted endings.

## Changes in v0.2.9

A centered filter uses the speed of neighboring readings to reduce jitter in steady gaze and head directions. It stops at gaps and changes of source. Camera review can estimate a short endpoint from a continuing profile after three consistent binocular crop readings. It stops at the first conflicting reading or at 100 ms. This estimate is marked in the review and clinical CSV. The measured timeline, time overlap and coverage continue to exclude the missing eyes. A match must overlap a measured part of the look.

## Changes in v0.2.8

Clinical gaze counts group up to 100 ms of confirmed blink inside the same look when both passes track the face. The player preserves the missing time. Measured durations, coverage and time IoU exclude it. The clinical interval export shows the unobserved milliseconds.

Install the research models once for automatic assistance. Two consecutive Gaze-LLE readings for another target in the scene can interrupt a camera look. The checkbox replays the original track without assistance when cleared. Visible caregiver runs, calibration windows and other target presets skip this correction. The CLI accepts a saved scene JSON after the movement file (use `-` for a missing movement file).

Gaze Review estimates looks toward a selected target and possible smiles throughout a recording. The player and MP4 show a full-clip summary in the upper left and the current gaze, smile and movement labels in fixed positions. The **Full clip** panel includes the same counts and shows how much of the recording was scorable. The optional arm overlay marks the estimated shoulders, elbows and wrists. This research tool cannot establish eye contact, determine emotion or provide a diagnosis.

## Gaze and smile review

- Open a recording once. The face analysis collects expression scores and eye geometry on the same frames. A local browser worker classifies expressions while the player calculates gaze. Both use source timestamps. Changing the gaze reference, calibration or filters reuses the smile result. If a browser cannot run the worker, the page uses the same algorithm locally and reports the fallback in **Frame evidence and performance**.
- The gaze label shows toward target, away or uncertain. The target is the selected reference. For parent-filmed footage, select **Near camera** only when the caregiver’s face is close to the lens. The standard review uses one subject and a fixed target. When the caregiver moves within the picture, see **Caregiver view and model evidence** below. If the target position cannot be approximated, avoid interpreting these values as caregiver-directed gaze.
- **Lip-corner smile** (blue) marks a sustained mouth pull without simultaneous confirmed cheek activity. **Partial smile** (rose) marks a candidate signal. **Combined smile** (purple) marks the overlap of both actions. **No smile detected** means both regions were measurable and AU12 was inactive. AU6 alone remains visible in the separate cheek results. **Smile uncertain** marks insufficient joint evidence without a positive signal. Gaze can remain uncertain throughout a smile.
- **Full clip** shows the recording length, time looking toward the target, observed gaze returns and disengagements. **All smiles** reports the inclusive count and measured duration. **Mouth only** reports mouth activity during measured cheek inactivity. **Combined smiles** reports the count and duration of purple segments. The panel also counts candidate signals, mouth pulls, cheek raises, reaches, reaches toward the caregiver and gestures. Directed reaches are a subset of reaches. Both the on-screen summary and MP4 show whole-clip totals. These times exclude uncertain frames. A dash means there was no scorable time. **Preview labels** controls both the summary and the current labels.
- Click either timeline lane to seek. Expand **Frame evidence and performance** to see the position plot, angles, vectors, individual actions and tracking quality.
- **Red triangles** mark disengagements at the same times as the event table. Click a triangle above the gaze lane to jump to the first observed away frame. The selected gap policy determines which transitions count. An initial away interval has no triangle. The moving line tracks playback across both lanes.
- **Preview tracking** starts on. Blue shows head direction and pink shows gaze. A dashed blue arrow marks an inferred head direction. The mouth has up to 40 fitted points. Orange follows the outer lip, ivory follows the inner lip and gold marks the two corners. Dots can appear even if the corresponding action is unscorable. Turn off **Preview tracking** and **Preview labels** for an unobstructed view.
- To inspect a missed smile, pause and expand **Frame evidence and performance**. Check the left and right mouth scores, mouth activity (AU12) and eye-region activity (AU6), including whether the lower-lid proxy was used. You can hide each set of dots and each vector separately. The dots show the face fit. See **What the estimates mean** for how short dips and weaker candidates are handled.
- **Export MP4…** opens a native Save As window. Choose a new file. The MP4 includes the summary, the current labels, the two-lane timeline, the color key and any source audio. Leave **Include tracking in MP4** off for the clinician copy. Turn it on to include the selected dots, vectors and arm segments. Preview visibility is independent of export. Protect exported video just like the original.
- When upgrading, restart the server and hard-refresh the page. Version 0.2.7 reuses compatible face measurements from v0.2.1 through v0.2.6 and automatically updates older arm tracks using saved infant areas when available. Earlier tracks lack lip positions and require one automatic reanalysis on opening. Only the optional model comparison needs a second installation.

## Start on Windows

1. Open the repository folder in VS Code. Choose **Terminal → New Terminal** and use **PowerShell** in that window.
2. Run `.\Setup-Face-Analysis.cmd` with Internet access. Setup uses 64-bit Python 3.12–3.14, creates or reuses `.venv`, installs the pinned packages and verifies the model files and optional browser runtime. Press any key after the success message.
3. Run `.\Run-Gaze-Review.cmd` and leave the terminal open. The local interface opens in a browser. If using an existing tab, press **Ctrl+F5**.
4. Open the original recording. Compatible cached measurements can be reused. Incompatible tracks are analyzed again. Subsequent opens reuse its measurements. **Reanalyze clip** forces a full new run and overwrites the saved track on success.
5. Use **Near camera** when the target is near the lens. Other presets are approximate fixed offsets. The selected target and rolling window are saved with the project. Changing either does not require a new video pass.

The 15-second window affects the rolling chart only. Click a marker or a timestamp to inspect the recording. Dot size, opacity and vector scale apply to the preview, position plot and optional MP4 tracking layer.

## Gaze settings

**Keep private reviews offline.** Install dependencies first, then disconnect before opening private recordings. A native dependency attempted an external connection during earlier testing. The app and worker use loopback. Store your project, source files, annotations, tracks and exports in a local folder outside any cloud sync. Never commit them to source control.

Opening a clip and **Restore recommended settings** use the same configuration in `web/review.mjs`. Resetting preserves the selected target, chart window and calibration. The title and side panel use the same version. The panel marks manual settings as custom. These defaults were selected on development recordings and need independent validation.

- The 3D fit supplies head pose and eye geometry. The original eye direction receives native-resolution pixel correction when available. Both yaw and pitch contribute to one angular distance on the unit sphere. A missing direction never creates a synthetic gaze arrow. The separate position plot uses blue for head direction and pink for gaze.
- **Stabilize head and gaze** uses separate head and eye reliability weights. Weight inputs include source, cross-pass agreement, eye size, lid visibility and binocular consistency. These are heuristic weights. They do not represent calibrated probabilities. The offline filter looks at most 100 ms to either side, reduces isolated spikes, and reduces smoothing during rapid motion. It preserves sharp, well-supported readings close to the decision boundary. Gaps in usable eye measurements break the gaze filter. A visible head can still be tracked independently.
- High-quality binocular evidence can confirm a turn after 130 ms and at least three consecutive readings. Ordinary strong evidence requires 200 ms. Borderline evidence requires 300 ms, extended to 400 ms for marginal reversals. Confirmation assigns the first supported frame retrospectively. Verification of returns and side-turn recovery are enabled. The default gap policy counts confirmed toward → uncertain → away transitions.
- The player and MP4 label uncertain gaps and inferred turn frames as uncertain. The full-clip rates exclude both. Gaze returns require a confirmed preceding away state and a sustained return. An initial look, a blink or a resumption after missing data alone cannot establish a new return.
- Compare with stabilization off on the same track. The Frame CSV includes release, weights, angles before filtering and final angles. Imported historical frame labels for down count as away. For new labels use toward, away, closed or uncertain.

## Clinician review

1. Pick the reference closest to the face of interest. **Near camera** approximates a face close to the lens. The software cannot identify whom the child sees. The green gaze intervals are positive looks. An uncertain frame alone does not establish a departure.
2. Open **Clinician review** below the player. Use **Load coding sheet** to read the first worksheet of a local .xlsx file. Select the matching video if the filename differs. The sheet is parsed in memory by the local Python server and clears on clip change or reload.
3. To evaluate a human-coded smile as a whole, use the **Overall smile** column. The reader also accepts **Social smile**, **חיוך** and **הופעה+משך חיוך חברתי** for this field. Use one heading per field. You can also paste intervals into **Overall smile times** and choose **Compare**. Keep these judgments independent of the estimated component actions. A missing whole-smile label leaves that score blank even if both component labels are present.
4. Select any measure to review start, end and span. Select a time to seek. The arm pass starts automatically and has its own progress bar. Its windows flag movement for review. Visibility of one arm does not establish what happened with the other. Crawling, balance and occlusion can mimic gestures or obscure a reach. The app caches the latest arm track with the clip.
5. Use **Clinical summary CSV** for duration, scorable time, return rates, each action’s events per valid minute, and the coactivation counts and proportion. Export **Clinical intervals CSV** for timings, source, per-mouth-event overlap, onset lag and movement windows. **Expression frames CSV** includes raw bilateral scores and estimates with blanks for unavailable signals. Columns ending in `_ms` use milliseconds. Clinical exports can include manual labels.

### Arm tracking and reaching

1. Open the clip. Face and arm workers can run concurrently in separate local hardware WebGL contexts. The opening subject search, decoding and movement scoring run on CPU. If the GPU worker fails, the arm pass restarts on CPU with fresh state. The progress line reports the backend. Use `$env:GAZE_DEVICE="cpu"` before launch to force CPU processing. Gaze and smile reuse the same face measurements.
2. Under **Clinician review → Arm tracking**, verify the subject. The first six seconds are sampled for a small, stable, horizontally reclined subject near a larger second person. Ambiguous clips default to **Full frame** and may track the adult. For two people, choose **Selected infant · caregiver in view** and check the boxes in **Set infant area**.
3. Pause the video. Draw the blue **Body** box around the infant including room for arm motion. Draw the gold **Head** box around the range of head positions. Coordinates use left, top, right, bottom order from 0 to 1. Both boxes stay fixed. Choose **Update arm tracking** to change the selection without reprocessing faces. The selected pose must have its nose inside the head box.
4. Turn on **Preview tracking** and **Arm overlay**. Mint marks the estimated left arm, orange the right, and a ring the wrist. Missing joints stay blank. Enable **Include tracking in MP4** to export the skeleton. Full-clip counts and current event labels are also included in a clean export. The timeline moves to the top when the arms occupy its usual position.
5. Select **Possible reach** or **Toward caregiver · subset** to inspect the peaks. A second body with a spatially separate head and shoulders must be observed around the peak for a direction estimate. The extended arm must point toward that person and end closer to them than the shoulder does. This is a two-dimensional estimate. It cannot establish the person's identity, the child's intent or contact. When the caregiver is off screen, direction is unscored.

**Visible arm segments** measures time with a drawable segment. **Usable for reach** reports frames with a measurable frontal or single-arm pose. A reach peak can occur during a short gap in wrist visibility. The frontal detector still uses the shoulder axis and estimates gestures separately. The selected-infant pass can use one complete arm. A reclined subject gets an additional rotated pose fit mapped back to the original frame. Both fits use the same pixels. With a stable shoulder, the detector checks for sustained growth of a patch with color similar to the subject's head region. It also needs measured motion. **Profile motion** requires a changing arm extension from a pose fit. **Profile flow** can support a reach during wrist loss when the contour rises, multiple tracked patches move upward, a shoulder was recently observed and a second person is visible in that direction. The flow check follows local pixels backwards and forwards to reject unreliable tracks. The wrist can be missing at the peak. The overlay draws only measured joints. Camera movement, lighting changes, occlusion, clothing, overlapping people and subject selection can affect the result. Check the overlay before interpreting counts.

A forward and backward exponential filter smooths visible joints and profile motion using actual timestamp spacing. The nominal 3 Hz setting controls the per-pass time constant. Missing joints and long gaps break the filter. The original frontal event rules and gaze filters are unchanged. A movement window shows evidence for review and does not measure the duration of an intentional action.

### Coding and comparison

The first row contains headings. Each subsequent row describes one uniquely named clip. Original Hebrew headings and their English equivalents are supported. A minimal sheet can contain just **Video name** and **Overall smile**. Other available columns are **Gaze toward face**, **AU12**, **AU6**, **Synchrony**, **Reach** and **Gesture**. Use start-end pairs in seconds separated by commas, for example `0.2-1.8, 4-5.2`. Times may also use minutes and seconds (`1:12.5`) or two dots (`1.12.5`). Both mean 72.5 seconds. A single dot always indicates decimal seconds. Enter `na` for observed absence and leave unscored cells blank. A timestamp without an end is a point. Duration scoring stops at the first such point in that measure. A point alone has no duration score. When a measure has only point labels, the clinician comparison pairs them one to one with reach peaks or event starts within ±500 ms. Mixed point and interval rows retain the nearest-time preview.

Time IoU divides the shared positive duration by the union of positive durations, using half-open intervals. Unobserved reference-positive time reduces agreement. Missing or unavailable channels are left unscored. Coverage is shown separately. Version 0.2.7 keeps **±500 ms** for each interval boundary in clinician review and by default for away-interval comparisons. Two intervals must overlap for a positive duration. Each can match at most once. A difference of exactly 500 ms passes and 501 ms fails. The tolerance changes only the comparison. Raw detections, durations and time IoU stay the same. The separate gaze departure point comparison keeps its ±1 s default. Full-clip gaze comparison pauses when camera calibration intervals are entered. The analysis never reads reference labels. The pilot defaults were selected using development clips, so scores on those clips are descriptive. Assess generalization on unseen children with labels independently coded before seeing the software output.

### What the estimates mean

- **Gaze recovery.** After full-frame detection, reverse tracking, and 3D fitting, an otherwise missing direction can come from a pose-localized face. Require accepted head consensus, a normal and a mirrored view, body visibility of at least 0.65, binocular geometry, eye width of at least 8 original pixels, and corrected gaze disagreement of at most 10°. The two views share pixels. They check consistency and cannot count as two independent observations. The new evidence is marked `crop_pair` in the frame CSV. The diagnostic plot maps coordinates back to the original image. Scoring follows the current review settings.
- **Gaze rates.** Divide observed returns and cumulative seconds toward the selected target by the valid gaze minutes. The older interruption chart has a different denominator, minutes spent looking toward the target.
- **Mouth action (AU12).** The estimate weights the stronger lip-corner score at 70% and the other at 30% to allow asymmetric smiles with an open or closed mouth. It can use agreeing mouth landmarks in two accepted crop views even if the gaze fit failed. Such mouth-only frames supply no cheek evidence.
- **Cheek and eye action (AU6).** The estimate uses bilateral cheekSquint when informative. A flat, low response triggers a lower-lid proxy if at least 30 usable frames span a second. The proxy checks bilateral lower-lid rise and a reduced opening against upper-quartile baselines. Blinks, severe closure and tracking gaps interrupt evidence. Head pose and squinting can confound this proxy.
- **Timing.** The detector uses a three-frame median within a continuous run. Each action needs at least three frames and its own sustained onset. After confirmation the onset can extend back at most 600 ms along the continuous rise above the midpoint between the thresholds. A gap closes the event. Quality weights reflect fit agreement and measurement quality. They are uncalibrated. The defaults in `web/smiles.mjs` require independent validation.

| Action | Onset | Release | Minimum quality | Minimum duration |
| --- | ---: | ---: | ---: | ---: |
| AU12 | 0.50 | 0.10 | 0.65 | 150 ms |
| AU6, cheek score | 0.20 | 0.10 | 0.60 | 200 ms |
| AU6, lower-lid rise in eye widths | 0.045 | 0.015 | 0.60 | 200 ms |

After a sustained mouth pull, measured intensity between 0.06 and 0.10 can sustain the event for up to 100 ms. Missing fits still break the event. Frontal **candidate signals** require a sustained joint rise in mouth and cheek signals relative to the preceding second. The separate review list excludes events within 300 ms of a combined smile. Candidates never increment the combined count or contribute to combined duration.

Each action rate divides its event count by its own usable minutes. Any positive intersection of confirmed actions contributes its exact duration to combined smile time. Touching endpoints contribute zero. The **AU12 + AU6 overlap** row reports combined activity separately from the inclusive **Smiles including partial** row. Do not sum them. Lag is the AU6 start minus the AU12 start.

The expression CSV includes `display_state` with the player label and `overall_smile` for the inclusive frame decision. The clinical summary CSV includes `mouth_only_ms` and `possible_smile_ms` for combined smile time. An AU12 event can span several blue and purple segments and still counts once. When cheek measurements are missing, a sustained AU12 event still counts as a lip-corner smile.

For the coactivation proportion, count each AU12 event once. A positive intersection qualifies even when AU6 begins earlier or ends later. Count a negative only if cheek measurements cover the entire mouth event. Otherwise mark it unknown. Divide the number with overlap by the number with or without overlap. Unknown events stay outside the denominator. Empty denominators appear as dashes or blank CSV cells.

### Reproduce a comparison

The browser needs no Node installation. For command-line replay with Node 22 or later, first generate a compressed track with the CPU command in **Reproduce an offline comparison** below. Supply that file, the clip duration in milliseconds and the exact worksheet video name. The example evaluates the default near-camera settings, without calibration. An optional last argument to the Node command can supply the JSON output of `limb_review.py` on the same recording. Keep the JSON private.

```powershell
.\.venv\Scripts\python.exe .\clinician_reference.py ".\private\coding.xlsx" "Clip A" |
  node .\tools\clinical.mjs ".\private\track.json.gz" 30000
```

### Caregiver view and model evidence

After standard setup, install the research models once if they are missing. Launch the app normally after setup.

```powershell
.\Setup-Research-Models.cmd
.\Run-Gaze-Review.cmd
```

The research installer checks for a working Python 3.12 x64 environment and reuses it. If the runtime is missing, setup tries Python Install Manager (`pymanager` or `py`) and then WinGet for the current user. It verifies the interpreter again before installing packages. The standard `.venv` stays separate. If setup reports an incompatible `.venv-research`, close the app, rename that folder to keep a backup and run setup again.

The one-time setup creates `.venv-research`. It downloads about 3.25 GB of model assets, plus Python packages and PyTorch. It checks SHA-256 digests and retains about 425 MB of model assets under `models/research`. To reuse an official PyAFAR v4 archive, run `.\Setup-Research-Models.cmd --pyafar-zip "D:\Models\models.zip"`. Setup selects CUDA 12.8 wheels when it finds `nvidia-smi`. Set `$env:GAZE_DEVICE = "cpu"` before setup and launch to request CPU. The model status reports the device used by Gaze-LLE. PyAFAR uses CPU. The ONNX workers report their active providers in the run data. Private clips and measurements stay local.

1. Open a clip. **Near camera** assumes the caregiver is close to the lens. Each model sample uses a source timestamp at about 5 Hz. The main review keeps its original frame rate. Two strong PyAFAR observations and ongoing support can refine the end of an existing lip-corner pull (AU12) or cheek raise (AU6). A combined smile requires both actions. Missing measurements stop extensions.
2. For a caregiver visible away from the lens, open **Clinician review → Caregiver view and model evidence**. Select **Visible in the scene** and draw separate blue infant and gold caregiver areas with room for movement. Select **Update caregiver view**. Both faces must be detected to estimate a look toward the caregiver. The pink dot shows the predicted target. These intervals are separate from the fixed-target timeline.
3. **Model samples CSV** exports source timestamps, face boxes, scores, angles, diagnostic votes and the alignment used. Empty measurements indicate unknowns. The newest successful model run replaces the saved pass for that recording. Labels only affect scoring, with one-to-one matches requiring overlap and both boundaries within ±500 ms for intervals.

The worker uses released [PyAFAR](https://github.com/AffectAnalysisGroup/PyAFAR) infant classifiers with HOG features and LightGBM. Without the full model set, a local PyAFAR installation can still refine expression timing. The developer comparison tool retains three-way voting for experiments.

The full worker also uses [Gaze-LLE](https://github.com/fkryan/gazelle) with [DINOv2 ViT-B/14](https://github.com/facebookresearch/dinov2), [YuNet](https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet), [MobileGaze](https://github.com/yakhyo/gaze-estimation) and [LibreFace](https://github.com/ihp-lab/OpenSense/tree/5a2ce87cb8e8754361e19d1bedfbd363f9eabec9/Utilities/LibreFace). Review the upstream terms, including PyAFAR’s noncommercial license and LibreFace’s USC research license, before use. The thresholds are experimental and need independent evaluation.

For command-line replay, use the original compressed track and recording from the same run. The example assumes a near-camera target. Use `--mode visible --infant L T R B --caregiver L T R B` with normalized left, top, right and bottom coordinates for a side view. The JSON includes each voter on the shared 5 Hz timestamps in `controls5Hz` to help separate the effect of voting from sampling and event grouping. For near-camera clips the Gaze-LLE voter can only supply away or unknown.

```powershell
.\.venv-research\Scripts\python.exe .\scene_pass.py ".\private\clip.mp4" --mode camera |
  Set-Content -Encoding utf8 ".\private\models.json"
.\.venv\Scripts\python.exe .\clinician_reference.py ".\private\coding.xlsx" "Clip A" |
  node .\tools\compare_models.mjs ".\private\track.json.gz" ".\private\models.json"
```

### Separate example-based side-view review

For a fixed camera, `tools/profile_review.py` searches for moments that resemble a manually chosen example. Run it separately from the automatic detector. The output ranks windows for visual review and has no effect on measurements, event counts or MP4 overlays. A visual resemblance cannot establish gaze direction, a social smile or a directed reach.

Use a small search region containing the visible facial features and a tighter reference patch inside it. Both arguments take left, top, width and height in original pixels. The sample period needs both example and comparison frames. Start the review after the sample period. The command below uses synthetic coordinates and times. Adjust them to the local recording.

```powershell
.\.venv\Scripts\python.exe .\tools\profile_review.py ".\private\clip.mp4" --region 100 60 120 100 --patch 140 90 40 36 --sample 1 5 --example 2 3 --review-from 6
```

Use upright footage near 30 fps. The tool uses NumPy and PyAV. With FFmpeg on PATH you can select `--decoder ffmpeg`. It keeps the cropped clip in memory. Processing cost grows with crop area and clip length. It samples reference patches every 200 ms and ranks later windows by how strongly and how long they resemble the example compared with nearby frames. Crop position, head turns, occlusion, camera motion and scale changes can all affect results. The rank score sets review priority. It has no probability interpretation. Keep outputs and annotations private.

<details>
<summary>Archived controls and experiments through v0.1.25</summary>

These historical instructions describe earlier interfaces. To compare older settings on a cached track, add `--history` to the comparison command below.

## Previous release notes

### Review interrupted turns in v0.1.24

Version 0.1.24 used the cached v0.1.23 measurements. Version 0.1.25 rebuilds them for expression and crop evidence.

The player distinguishes an individual eye reading from a confirmed event. **Away this frame · event unconfirmed** means both passes and the head agree on a side turn, but the evidence was too brief to confirm a departure. **Looking away** marks a confirmed departure on an observed frame. **Estimated look away** marks an inferred interval. These intervals have no eye vector.

In the frame CSV, `unconfirmed_away_reading` identifies isolated readings. `turn_link` distinguishes a gap with continuous head fits (`fitted`) from one containing a single lost fit (`single_view` on that frame, `bracketed` on the surrounding gap frames). `reverse_head_yaw_deg` records the reverse pass's head yaw separately from its gaze yaw.

## Recover head tracking in v0.1.23

Restart Gaze Review and open the original clip. The app rebuilds older measurements once in track format 13. No new dependencies or model downloads are required for an existing v0.1.22 installation.

Open **Frame evidence and performance** to see how the app obtained the head angle, which eye passed its geometry checks and whether a gaze vector is available. A head can remain visible while the eye direction is unknown. These are evidence categories. They do not express calibrated probabilities.

| Display | Evidence |
|---|---|
| Solid blue arrow | A head orientation from the current frame. The panel identifies a fresh face fit, reverse recovery, agreeing crops or a coarse body estimate. |
| Dashed blue arrow | A short 3D interpolation for display only. It cannot provide an eye direction, contribute measured head coverage or confirm a departure. |
| Hollow yellow circle | A body-based location. Without an arrow, the head angle is unknown. |
| Pink arrow | A gaze estimate when available. A dashed pink arrow denotes a simulated downward direction. |

When the forward face tracker misses, the body tracker still receives that frame. If a face was tracked in the last 500 ms, a separate single-image detector tries the upright full frame. The new nose must be within 45% of the previous forehead-to-chin span and the new span must be 65–150% of the old span. The app validates the eyes independently on accepted fits. The reverse pass stays independent.

A fallback crop needs at least two usable views. Yaw spread must be at most 15° and pitch spread at most 20°. An off-center view is discarded individually. A consistent moderate turn can supply a head angle. Counting a sustained turn from crop evidence still requires every contributing view to reach 55° on the same side. Weaker views that all reach 45° on that side can remain inside a gap of up to 100 ms between qualifying turns. The gap is inferred and adds no measured time. A conflicting reverse head fit cannot supply a head or gaze direction to any preset.

When a head angle is missing, `temporal_pose.py` can interpolate between two compatible 3D fits or two agreeing profile poses. It follows the shorter rotation between measurements up to 150 ms apart, subject to motion, subject location, scale and visibility checks. No extrapolation is performed. The frame CSV separates measured angles from `temporal_*` fields and records `tracking_head`, `tracking_right`, `tracking_left`, `tracking_gaze`, `full_frame_retry` and `crop_*`. Raw eye support may still be present during a blink while the output vector is withheld.

## Check short side turns

For **Near camera** with a fitted model, **Connect brief gaps in eye tracking during side turns** starts enabled. Clear the checkbox to compare on the same measurements. **v0.1.24 review** also enables the head-relative and eyelid checks and requires support for longer gaps. Switch to **v0.1.19** to turn off side-turn recovery within that review preset. The preset buttons preserve your camera intervals.

A quick turn can hide one eye before the usual 200 ms of measured evidence has accumulated. The optional rule in `web/turns.mjs` checks for strong horizontal gaze in the same direction on both sides of an interruption. It uses the fitted 3D head pose to check continuity.

- Gaze yaw must reach 27° on both sides. From the last measurement through the next, head yaw must stay at least 40° to that side and reach 45° at least once.
- The preceding continuous sequence must include at least two binocular samples with both tracking passes agreeing, totaling at least 100 ms within the 400 ms before tracking resumes.
- Each interruption can last up to 200 ms. A time step over 100 ms breaks the sequence. With continuous face fits, an interruption over 100 ms also needs reverse-pass head support within the gap and a second same-side gaze reading after it.
- A single face fit may be missing inside the interruption if one usable crop agrees with both adjacent fitted head poses. Those poses must be at most 100 ms apart. All three views must agree within 15° of yaw and 20° of pitch. Both tracking passes must agree on gaze before the interruption and on two consecutive binocular readings after it. The first returning reading may be monocular. The crop and interpolated pose never count as measurements on that frame.
- The sequence must contain at least 200 ms of measured same-side eye direction. An inferred frame has no gaze vector and contributes no time toward confirmation, observable coverage or scorable away duration. The frame CSV marks it with `turn_bridge` and `inferred`. The events CSV reports `inferred_ms`. The method flag is `side_turns_active`.

A person can move their eyes during an occlusion. The continuity estimate can miss that change. Use the timestamps to inspect the original frames before accepting a result.

### Compare complete away intervals

Under **Compare with reference times**, select **Load intervals (.txt)**. The file is read locally and scored immediately. You can also select **Away intervals · start and end**, paste intervals and click **Compare**. Use nonoverlapping start-end pairs in seconds or minutes and seconds. For example, a synthetic file could contain the following two lines.

```text
2.1-3.4
0:05.000-0:06.250
```

Each detected departure can match one reference. A match requires positive overlap and both boundaries within the selected tolerance. The comparison maximizes matches, then minimizes the sum of absolute boundary errors. A detected end is where the away span stops. Tracking loss can end a span without confirming a return. Signed errors equal detected time minus reference time. Overlap is intersection divided by union (IoU) over whole spans, including inferred time. Means describe matched pairs only. The comparison excludes any span that overlaps a camera calibration window padded by the tolerance. The labels stay separate from the detector and clear when a clip changes or the tab reloads.

For the command line, use the saved track and duration from the replay instructions below. Substitute your own paths and duration.

```powershell
node .\tools\compare.mjs track.json.gz 30000 --intervals reference.txt --tolerance-ms 500
```

Use `variants.opening.awayIntervals` for the new opening settings and `variants.control.awayIntervals` with side-turn recovery off. Compare `variants.lids.awayIntervals` and `variants.turns.awayIntervals` for the same interval labels. The separate `disengagements` score uses only interval starts. The original list of departure timestamps is still supported.

## Compare v0.1.19 with v0.1.18

Choose **Near camera** and select **v0.1.19**. Switch to **v0.1.18** for the same settings with the eyelid check off. Both use the same fitted track and keep manual calibration. Selecting a preset replays the full track without running the detector again.

The optional check uses each iris center’s distances to the upper and lower lids, measured at the same horizontal position. A per-eye median from at least 30 clear open-eye samples spanning at least one second supplies the baseline. The feature is inactive without enough qualifying samples, the fitted head model and head-relative tracking.

- **Direction during an away look.** Both irises must be lower by at least 0.025 eye widths relative to both their corners and fitted sockets. For at least four consecutive samples spanning 200 ms, the upper margins must be under 70% of baseline and lower margins under 105%, with head yaw below 25° in magnitude. A dashed down arrow replaces the angular arrow on supported away frames. The unmodified measurement and reason remain available in the frame export. This check alone cannot create a departure.
- **Return toward the camera.** Both upper margins must be below half their usual values, with the normalized lower margins exceeding the upper ones by more than 0.20. At a possible new look, at least two such samples lasting 100 ms without a stable binocular pair stay uncertain. A confirmed ongoing look is protected. This may delay a true return or hide a brief one.
- **Limits.** Both passes must agree and both eyes must pass the socket and lid checks. A gap over 100 ms breaks the run. Squinting and sideways looks can still mimic a downward look. The head model, iris centers and lid margins share landmarks. A simulated direction cannot give a physical gaze angle or identify the target.

Inspect `lid_review_active`, `lid_down`, `prior_lid_evidence` and the four margin ratios in the frame CSV. A frame withheld at a return has evidence `lid_obscured` and no displayed gaze vector. The eye and head measurements remain available for additional analyses.

### Compare frame labels

Open **Compare with reference times → Compare individual frames**. Paste a two-column CSV with one timestamp per line, then select **Compare frames**. For example, a synthetic label set looks like this.

```csv
time_ms,label
250,toward
800,down
1200,away
1700,closed
2000,uncertain
```

Use unique integer milliseconds from the start of the same clip. `away` means another clear direction. Rows are the reference labels and columns are the displayed categories. `down` in the prediction column means a simulated down arrow. For the binary score, down counts as away. Closed and uncertain labels are separate. Inferred and missing measurements count as unknown. Select a timestamp under the table to inspect a down label classified as toward. The panel excludes calibration windows plus one second on either side. Changing presets recalculates the scores. The labels never enter the tracker and clear on reload or clip change.

For evaluation, define the target in advance. Keep labels for departures and returns separate. Have reviewers label frames without seeing the overlay, including turns and occlusions. Use different infants for tuning and evaluation. Report disagreement and unscored time alongside coverage.

## Reproduce v0.1.18 on a saved clip

Select **Near camera** and **v0.1.18** in the Full clip panel. Compare with **v0.1.17 defaults**, or change one control at a time. The preset is optional. It needs a fitted eye model and reuses the current fitted track. All preset buttons keep the chosen target, camera calibration intervals, reference labels and rolling window. Opening a different recording or reloading restores the opening settings.

| Change in the new preset | Effect |
| --- | --- |
| **3D geometry without ray correction** | Retain the fitted head, eye sockets, lid visibility and binocular stability checks. Use the original gaze angles before pixel fusion and manual calibration. The fitted eye rays remain available for inspection. They cannot supply a missing direction in this mode. |
| **Use head-relative downward tracking** | Enable the v0.1.17 downward detector. |
| **Continue downward looks with partial iris visibility** | Extend an established downward look through sustained narrowing when both iris positions are still measured. A dashed arrow indicates a direction category. Its angle is illustrative. Requires head-relative tracking and pixel fusion. |
| **Count supported transitions only** | Keep brief gaps and supported longer gaps in the event count. Send the remaining long gaps to **Gaps held for review**. Select the first timestamp to inspect the preceding second. |

The continuation rule requires at least 300 ms of uninterrupted downward evidence followed by at least 200 ms of weaker readings. At each step both passes must agree, both irises must remain lower relative to the eye corners and the fitted sockets, and at least one usable eye must have 30% estimated iris visibility. A downward shift of the dark center in an eligible eye must cover at least half the extension. The rule stops after 250 ms without pixel support. A blink, lost fit, missing eye position or timestamp step over 100 ms breaks the sequence. The same landmarks contribute to several checks, and a prolonged squint can still fool the detector.

Frame CSV records the category as `partial_down`, preserves the earlier reason in `prior_partial_evidence`, and leaves the measured gaze vector empty for those frames. The summary and comparison exports include `gap_policy` and `partial_down_active`. Counting fewer events by withholding weak gaps can also discard real departures. Check sensitivity across the three tolerances and verify what the annotator marked before selecting a default for another recording.

## Review the same clip with different estimates

Select **v0.1.17 defaults** to use the earlier control settings on the new measurements. Changing the following controls replays the stored measurements immediately. Each clip opens with the control blend, the head-relative downward option off, and no manual calibration.

| Control | What to check |
| --- | --- |
| **Eye direction → v0.1.16 blend** | The original estimator limits the 3D correction to at most 3° before pixel correction. This is the control. |
| **Adaptive 3D blend** | Weights the two estimates using iris visibility, model fitting error, filter uncertainty, eye-ray divergence and disagreement between tracking passes. Similar-quality models in conflict over 24° leave direction unavailable. Other evidence such as a confirmed profile can still support an away state. |
| **3D first** | Uses the independent binocular estimate wherever supported, with the original eye direction as fallback. Pixel correction, timing rules and head-only recovery remain separate. |
| **Use head-relative downward tracking** | Compares the height of each iris relative to its socket with the open-eye baseline. Try this by itself first. It requires eye fitting, the Near camera reference and the downward option. |

The independent estimate has its own filters. Each measured eye must pass fitting and visibility tests. A usable 3D pair can supply a missing original direction only with stricter checks on visibility, divergence and uncertainty. Extra pairs include partially closed eyes with usable geometry. More 3D pairs or more scorable time do not establish greater accuracy.

The head-relative cue needs 30 open-eye frames spanning a second, sustained bilateral descent for at least 200 ms, and narrowing of both lids. Consistent dark-center shifts in the eye pixels can support smaller movements when pixel fusion is enabled. A visible steady pair is protected. Blinks, invalid fits and tracking gaps break the sequence. A simulated arrow indicates the direction of a supported downward look. It carries no measured pitch. If downward evidence accounts for at least half the preceding away interval, the re-engagement check looks for reopening before counting another departure. Inspect rejected looks in **Unconfirmed returns**.

**Frame evidence and performance** reports eye source, disagreements and movement candidates. Refined movement labels use spherical angular separation and a 200 ms trajectory. They distinguish smooth motion, a stable gaze direction during head movement, and brief eye-led shifts supported by bilateral socket motion. They are descriptive. Frame CSV includes both original and refined labels. They never create departures.

### Optional camera calibration

In **Calibrate from confirmed camera looks**, enter stable open-eye intervals as start-end pairs, for example `3.2-3.8, 1:04-1:05`. Use known looks into the lens, ideally with several head orientations. Do not use departure marks as calibration samples. Select **Apply**. Select **Clear** for the uncalibrated comparison. Windows are held in this tab and reset on clip change or reload.

Each accepted window contributes one median angular error in head coordinates, using both passes and at least five measured frames over 200 ms. The correction rotates with head pose. The app rejects unstable samples, incompatible windows and offsets over 25°. It reports the correction and usable frame count. An incorrect target or consistently biased annotations can worsen the result. All comparisons mask entered calibration windows plus the tolerance on either side, including when comparing with the control. Clear intervals to restore whole-clip scoring. The timeline still shows the whole clip.

## Compare the fitted model with v0.1.11

Open the same recording once to rebuild the local track. Starting with **v0.1.17 defaults**, clear **Fit eyes and filter motion for this clip** and **Verify re-engagement after looking away** together to reproduce v0.1.11. Both controls update the timeline and event comparison immediately. Try either alone to isolate the effect. Counts and the frame CSV reflect the current review.

**Fit eyes and filter motion** uses up to 180 open binocular observations spread across the clip. At least 40 samples over 1.5 seconds and 8° of yaw or pitch variation are required. A bounded nonlinear least-squares fit uses projected iris displacements and two rim diameters. It estimates an effective sphere center, iris radius, axial distance and neutral direction per eye. Symmetry and size priors constrain the fit. All dimensions are relative to the local eye width. Assumed neutral direction may be biased if the subject mostly watches a single object. These are approximate geometric parameters for this clip. They cannot establish anatomical dimensions or the true fixation point.

The camera fit uses multiple poses and tests reprojection error on separate frames and landmarks. It first tries a centered principal point, then a free one. A candidate must improve the previous error by 2% and satisfy bounds. Otherwise projection uses the image center and a focal length of 0.9 times the longer edge. Look for **Camera intrinsics assumed** under **Inspect 3D model**. With insufficient eye data the original model remains available.

The two eyelids are fitted separately. The iris fraction estimates the overlap of a projected ellipse with the opening. Head and eye extended Kalman filters use angular positions and velocities, reset on tracking loss, and skip missing measurements. Filter uncertainty is a model estimate in degrees. The motion labels describe rapid shifts, possible smooth pursuit, possible fixation and blinks. They cannot determine the object of attention.

**Verify re-engagement** applies after an away state. A return needs a steady binocular window or at least 500 ms with strong two-eye support for half the duration. A steady near-camera pair can confirm a borderline return with 200 ms of measured toward evidence, at most 6° dispersion, and consistent iris visibility. Weak returns remain uncertain. Inspect them under **Unconfirmed returns** and seek to the underlying frames. A confirmed toward → uncertain → away transition still counts once by default. The unknown interval adds no gaze time.

The frame CSV reports the upper and lower curves and iris fraction. Lid heights use eye widths, positive down from the eye-corner line. Socket offsets use eye widths, positive up. The performance CSV reports camera settings and fit counts. The software never reads reference times during calibration.

## Experimental 3D model

Open **Frame evidence and performance → Inspect 3D model**. Rotate the view to separate the head axis (blue), camera axis (white) and each eye ray (pink). The point cloud is a fitted template with the current pose. It does not reproduce changing expressions. The normal video overlay still shows the final estimated direction or a dashed simulated downward cue.

Clear **Use 3D head and eye model** and **Verify re-engagement after looking away** to compare with v0.1.10 on the same data. The switch updates the timeline immediately. Keep pixel tracking unchanged for that comparison. The 3D switch starts enabled on this experimental branch. The model can add false events, particularly when the head turns or the eyes are partly hidden.

Both CPU and WebGL capture all 478 landmarks with relative depth. A single-subject template uses at least 30 frontal, open-eye frames spanning at least one second. The pose fit registers 436 points, with reduced weight for unstable regions, the mouth and jaw. The 42 eye points stay out of the rigid fit. The app combines the registered rotation with MediaPipe's rotation and expresses it relative to the lens. Failed fits retain the earlier estimates.

With eye fitting disabled, each eye uses a sphere whose radius is assumed to be 0.46 times its median-template eye width. The model projects the iris onto that sphere, with an optional check against two rim diameters, then filters each ray separately. A weighted blend limits the contribution of inconsistent 3D estimates before optional pixel correction. The frame CSV includes both rays, fit error, the 3D contribution and the final angles. Missing gaze data is never filled by sphere geometry alone.

The unit of distance is the span between the two outer eye corners. Closest approach and ray separation are shown only for sufficiently converging rays passing close to each other. They are experimental geometry diagnostics. Neither metric depth nor the true fixation target is known. Local track data includes the fitted template and rotations. Dense per-frame landmark clouds are discarded after reconstruction.

## Comparing pixel and landmark tracking

With **Near camera**, toggle **Combine eye pixels and landmarks** to compare both methods on the same cached measurements. The image pass reads local video pixels after landmark reconciliation, including in forward-only mode. It adds processing time. No new model download is needed. Clear the pixel, 3D and re-engagement checkboxes for the pre-fusion classification rules.

The app estimates a dark iris/pupil center inside each eye using contrast, eye corners and lids. At least 30 usable open-eye samples spanning one second establish typical differences between the pixel and mesh estimates. This calibration assumes one subject. It cannot establish where the lens is from unlabeled footage. Agreement, contrast, eye size and head angle control correction strength, capped at 5° per axis. A persistent saturated region below the eyes can strengthen a downward cue only when both eyes shift down, lids lower and the landmark cue already indicates a conflict. The region can be clothing or background.

A two-state temporal model estimates switching frequency from strong adjacent readings. It can revise weak angular runs up to 250 ms bracketed by agreeing evidence. Missing eyes and blinks interrupt this step. By default the event counter counts toward → uncertain → away once and records the gap separately. Reference timestamps are used only for comparison. The Toward start column checks the same timestamps against toward intervals beginning after time zero, including those following tracking gaps. It is independent of the disengagement score.

Expand **Frame evidence and performance** to see calibration counts and a time-weighted angular heatmap. Its center is the camera axis. Colors scale to the busiest bin in each run. The frame CSV keeps original yaw and pitch alongside corrected angles, pixel coordinates in eye widths, normalized region coordinates and fusion weight. Simulated arrows are excluded from the map.

## Direction and movement

The blue arrow projects estimated head direction from the nose or recovered head center. The pink arrow projects combined gaze from between the irises. Toggle either arrow or change vector scale independently of dot opacity. A ring represents a short screen projection. Missing or conflicting evidence can suppress an arrow. These are orthographic projections of estimated unit vectors in camera-relative coordinates (right, up, toward lens). They do not locate a target in the room.

Open **Frame evidence and performance** for both vectors and motion estimates. The frame CSV also includes speeds, dispersion and movement flags. The detector measures 21 points per eye. Two corners set scale and rotation. Seven points per lid define quadratic curves evaluated at the iris. The reported center and two opposite rim midpoints give a median iris position. Poorly fitting contours receive lower weight or are rejected. The nose, forehead and chin support tracking and the face transform supplies head rotation. The overlay still draws a subset to keep the eyes visible.

CPU, WebGL and crop retries use the same landmark set. The frame CSV reports iris diameter, center disagreement and lid fit error as fractions of eye width. The player converts errors to pixels. These measure geometric consistency and cannot establish true gaze accuracy. The original mesh coordinates come from the same model, so even perfect agreement can coexist with an incorrect gaze estimate. Pose recovery uses the nose, ears, shoulders and hips when available.

The three trackers in `web/motion.mjs` use video timestamps. Head speed uses yaw and pitch, and iris speed uses offsets relative to eye width. Speeds use a 60–120 ms baseline and reset on missing inputs, source changes or steps over 100 ms. A stable direction spans at least 200 ms with at most 6° dispersion. A stable toward interval establishes a temporary fixation reference.

For a confirmed direct departure, **Movement** links to a possible earlier motion onset. Within 500 ms of fixation, the measured offset must increase by at least 8° with outward speed of at least 30°/s and either head speed of at least 20°/s or iris speed of at least 0.18 eye widths/s. The tracker then traces the adjacent outward movement back toward the last stable direction. The Events CSV stores this separately as `movement_ms`. A missing value means evidence was insufficient. The count, rate and reference comparison use the first confirmed away interval's start. Head motion alone cannot create an extra event.

## Borderline upward gaze

For **Near camera**, a stable estimate just above the lens can be marked **estimated from both eyes**. The rule looks for 300 ms of steady direction with at most 3° spread, a near-frontal head, both passes agreeing within 3°, open centered eyes and low contour errors. It applies only to a borderline upward estimate between 20° and 27°. The geometric arrow and measured angles remain unchanged. The frame CSV records `pitch_tie`. Clear **Use stable eyes for borderline upward gaze** to compare without rerunning the video. It defaults to on for each clip. This heuristic can confuse a target above the camera with the camera itself.

</details>

## Interpret the output

- **Observed look starts** count transitions from away to toward. The clip can start during a look, or a look can resume after tracking was lost. See **Gaze intervals** for all toward segments.
- **Disengagements** count a sustained transition from toward to away. The timestamp is the first supporting away frame. Toward → Uncertain → Away counts once by default, regardless of gap duration. Toward → Uncertain → Toward and a clip ending in uncertainty do not count.
- **Scorable footage** excludes uncertain time and short inferred gaps between matching head turns. Those inferred frames are flagged on the overlay and in the frame export. **Gaze share** divides toward time by scorable time.
- **Interruption rate** divides departures by minutes of toward time. Rates can spike when the denominator is small. The chart leaves a gap when the denominator is zero.

Expand **Frame evidence and performance** to inspect head yaw, pitch, roll, each eye's geometry, instantaneous evidence, temporal decisions, device, throughput and stage timings. The angles and support categories are estimates. No category is a calibrated probability.

## Departures across uncertainty

Purple diamonds mark gaps over 150 ms before an away state. Orange triangles mark counted departures at the first observed away frame. Time within a gap stays uncertain. The exact departure could be anywhere between the end of the last look and that frame. **Supported gaps** have additional tracking evidence. Gaps with evidence only at the endpoints can include long tracking failures or a change of subject. Both groups count by default. Choose **Count supported transitions only** to exclude endpoint-only gaps, or **Exclude all long gaps** to omit both groups from totals, rates, counted events and reference comparison. All groups remain in the transitions export with a counted flag. This resets on opening a clip.

When both tracking passes disagree on the precise angle but each estimates at least 27° of horizontal deviation on the same side as a face yaw of at least 27° relative to the target, the usual duration test can establish away. The player withholds the pink arrow for those conflicting turns. Raw angles remain in the frame CSV.

**Gaze intervals** lists every green segment. Repeated segments separated by a brief blink or short loss with continuous head evidence can share a look number. Time spent in a gap is excluded. An observed start still requires a preceding away state. The number of green segments, look numbers, starts and departures can differ.

## How detection works

- PyAV decodes the complete video using source timestamps, corrects display rotation and supplies one frame at a time. Untimed or non-increasing timestamps are skipped. A long timing gap becomes uncertain.
- A second independent video tracker reads the clip in reverse using bounded blocks of decoded frames and aligns observations to original timestamps. A native-resolution crop can recover weak eye fits. Compatible directions are averaged, differences over 12° are flagged and conflicting measurements cannot directly establish a new look. Two passes of the same model can share systematic errors.
- In `web/engagement.mjs`, gaps up to 2.5 seconds can receive a supported label when head tracking is continuous and directional support exists on both sides. Longer gaps within that bound require evidence inside the gap too. Brief bilateral closures with reopening receive a blink flag. A per-clip open-eye baseline helps resolve borderline angles for the camera reference. This is a geometric heuristic, not a personal calibration against a known fixation target.
- `gaze_features.py` checks the eyes separately. It rejects implausible iris positions, tiny or closed eyes and strong disagreement. Width and lid opening weight the remaining measurements. The face transform combines head direction with iris movement.
- If full-frame redetection fails, `head_recovery.py` uses pose to locate the head and scales the crop by torso length when the shoulders overlap. In a side roll, strong 3D ear depth and nose direction can agree on a turned head. Otherwise the crop is retried across scales and mirrored views. Body position alone cannot establish direction.
- `web/gaze.mjs` contains experimental angular and timing settings. `web/stabilize.mjs` computes the separate reliability weights and filters measured directions. Sustained large head turns can establish away while the eyes are unavailable. Matching profiles can span up to 100 ms of inferred direction.
- A blue line along the green timeline marks stable binocular direction toward the reference. It requires both usable eyes with sufficient opening and at most 6° combined yaw and pitch dispersion over a 200 ms window. See **Frame evidence and performance** for the total and the frame CSV for `stable_binocular_toward`. These windows leave the broader toward state and disengagement counting rules unchanged. They cannot establish the actual focus of attention.
- Parallax, occlusion, low resolution, moving targets and changes of subject can cause errors. The subject continuity check is based on face position and scale. It cannot identify a person across a long loss of tracking.

## Compare external annotations

Use **Compare with reference times** after detection. The default comparison scores the first observed away frame. Use the interval option to compare both boundaries. **End of last toward interval** uses the other edge of a gap for the same departures. It is a sensitivity check and leaves the recorded events unchanged. **Observed look starts** requires a preceding away state. **All toward starts** also includes resumptions, excluding time zero. The two start modes share their own list of onset labels. The extra column in a departure comparison checks timing against all toward starts and never changes the departure score.

For departures, enter the first instant of each departure as seconds or minutes and seconds, separated by commas or spaces. Each label and detection can be matched once. At each tolerance (±0.5, ±1 and ±2 seconds) the comparison maximizes matches, then minimizes total absolute timing error. Signed errors are detected time minus reference time.

Reference times are held in the current tab and cleared when changing recordings or reloading. They are excluded from inference, baseline estimation and saved projects. Check whether the annotator marked the start of a look, the end of a look or a visible turn before interpreting agreement. Report false positives, misses and timing as well as coverage. Use independently labeled recordings to assess generalization.

| Export | Contents |
| --- | --- |
| Events | Departures, gaps, inferred time and scorable away duration |
| Intervals | Toward spans, observed starts and end reasons |
| Summary | Clip measurements, device and version |
| Rolling rate | Time windows, supporting counts, gaze seconds and rates |
| Frame | Per-eye geometry, body and head cues, raw angles, evidence and final state |
| Transitions | Supported and endpoint-only gap bounds, inclusion status and selected reference |
| Performance | Backend, renderer, package version, model hashes, stage times and fallback |
| Comparison | Matched, missed and extra events, error, precision, recall, F1 and mean absolute error |

## Reproduce an offline comparison

The browser comparison needs no Node installation. To compare the methods as a batch, use Node 22 or later and the existing Python setup. These PowerShell commands create sensitive measurements in a temporary file and remove it on completion. Enter the actual duration in milliseconds and supply annotations in seconds or mm:ss.sss.

```powershell
$clip = Read-Host "Full video path"
$duration = Read-Host "Duration in milliseconds"
$marks = Read-Host "Departure times separated by spaces"
$track = New-TemporaryFile
try {
    .\.venv\Scripts\python.exe .\face_analysis.py --track "$clip" .\models\face_landmarker.task $track.FullName | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Analysis failed" }
    node .\tools\compare.mjs $track.FullName $duration "$marks"
} finally {
    Remove-Item -LiteralPath $track.FullName
}
```

Use `--starts "…"` for a separate onset list, `--camera "…"` for manual calibration intervals, or `--tolerance-ms N` to specify a tolerance in milliseconds. The default is ±500 ms with `--intervals` and ±1 s for point-only input. Without separate start labels, onset matching is a diagnostic check against departure times. The JSON reports matched, extra and missed events, signed errors, F1, coverage and replay time for each variant. Compare calibrated runs with the control in the same output because both exclude the calibration windows. The elapsed times exclude video processing.

The command reports `opening` (the recommended settings) and `unstabilized` on the same data. Add `--frames labels.csv` for frame scores or `--history` for earlier variants, including `previous` (v0.1.25 opening settings) and `turns` (its v0.1.24 review button). With `--camera`, compare `openingCalibrated` and `unstabilizedCalibrated` on the same windows. All variants exclude calibration intervals and timing margins. Incomplete annotations can raise the unmatched rate.

For an aggregate jitter check, run `node .\tools\stability.mjs $track.FullName $duration` inside the same temporary-file block before cleanup. Multiple track and duration pairs can follow. This compares v0.1.25 opening settings and current defaults on identical, non-inferred triplets with steps no greater than 70 ms. It reports the RMS distance between the middle unit vector and the time-weighted interpolation of its neighbors. Actual rapid motion contributes to the measure. Interpret it alongside reference agreement and coverage.

### Test image preprocessing separately

The normal tracker still uses the original eye pixels. To test bilateral smoothing, contrast-limited adaptive histogram equalization (CLAHE) and their combination, run the following inside the previous PowerShell `try` block before the temporary track is removed. The output folder must be new. It contains sensitive measurements, so keep it local and remove it after your analysis.

```powershell
$variants = Join-Path $env:TEMP ("gaze-patches-" + [guid]::NewGuid())
.\.venv\Scripts\python.exe -m tools.eye_ablation "$clip" $track.FullName "$variants"
if ($LASTEXITCODE -ne 0) { throw "Eye patch comparison failed" }
Get-ChildItem -LiteralPath $variants -Filter *.json.gz | ForEach-Object {
    Write-Host $_.Name
    node .\tools\compare.mjs $_.FullName $duration "$marks"
}
```

The tool checks the presentation timestamps and reproduces the original pixel measurements before writing variants. Only the grayscale eye patches change. The bilateral filter uses a five-pixel diameter and sigmas of 25 for intensity and 2 for position. CLAHE uses a 2 × 2 grid and a clip limit of 2. The combined variant applies the bilateral filter first. Face landmarks, 3D measurements and tracked color regions stay fixed.

## GPU and timing

The decoder prepares one frame ahead of inference in each pass. Reverse seeking retains its existing bounded block. `decode` measures time still blocked waiting for the next converted frame. `pixels` measures the additional Python image wrapper. Their definitions differ from earlier releases. Compare full elapsed time across versions. Set `$env:GAZE_PREFETCH = "0"` before launch for a sequential check, then remove the variable to restore overlap.

WebGL uses one upload per normal and mirrored crop pair. It still runs both fits in order. A full 478-landmark reply uses a binary float32 packet with implicit indices, the optional transform and six named expression channels when present. The Performance CSV includes local pixel bytes, result bytes, call and exchange counts, and Python worker CPU seconds. Round-trip time includes browser task time, local transfers and conversion. It overlaps the reported analysis stages. Video decoding remains on the CPU.


The app now initializes GPU inference inside the browser displaying Gaze Review. This uses an embedded loopback worker with its own WebGL context, so no separately launched Edge or Chromium process is necessary. Keep the review page open during both passes. After updating, choose **Reanalyze clip** to replace a cached CPU result.

For a standalone startup probe, run `.\.venv\Scripts\python.exe .\gpu_backend.py`. Auto mode for this command opens a separate tab in the default browser, prints the local URL if it needs to be opened manually, and waits for the worker. It processes no video. To test isolated browser launch as before, explicitly set GAZE_GPU_MODE to headless or window.


For explicit isolated-browser runs, set `$env:GAZE_GPU_MODE = "headless"` or `"window"`. The standalone benchmark retains isolated browser auto-selection by default; on Windows it tries a separate application window after a headless connection failure. `GAZE_GPU_BROWSER` selects an installed executable for isolated mode; Chromium and Brave installation folders are also checked. To return to embedded GPU inference in the app, remove both overrides. All worker assets and frame transfers use loopback. If initialization fails, the interface reports the reason.

The reverse pass adds processing time. For a faster forward-only run set `$env:GAZE_PASSES = "1"` in VS Code PowerShell before starting the server. Restore both passes with `Remove-Item Env:GAZE_PASSES -ErrorAction SilentlyContinue` and restart. Changing the number of passes invalidates the cached measurements. Check **Frame evidence and performance** for the reverse frame count, crop fits and disagreements.

Python MediaPipe and the local MediaPipe Tasks Vision bundle are pinned to 1.4.0. In auto mode, the app attempts hardware WebGL2 through the browser displaying the review page. The worker rejects known software renderers. The driver selects the adapter. Check **Frame evidence and performance** to see what it reported. Video decoding, image conversion and scoring still use CPU resources. Browser task time is part of the measured face, pose and recovery stages.

When the GPU fails, analysis restarts on CPU from the first frame. The interface reports fallback and its reason. To request CPU explicitly, run `$env:GAZE_DEVICE = "cpu"` in the same PowerShell terminal before launching. Use `Remove-Item Env:GAZE_DEVICE -ErrorAction SilentlyContinue` and relaunch for auto mode.

An optional benchmark runs both complete backends sequentially without writing to the project database. In the VS Code PowerShell terminal, run the following commands and paste the full video path without quotes when prompted.

```powershell
$clip = Read-Host "Full path to the video"
.\.venv\Scripts\python.exe .\benchmark.py "$clip"
```

Add `--monitor` for local machine-wide CPU samples and, when `nvidia-smi` is available, GPU usage, decoder usage and VRAM by adapter. Other programs affect those counters. Unsupported counters remain missing. Check the reported renderer to identify the adapter used for WebGL. The optional sampling itself adds overhead. For a default-browser GPU benchmark, set `$env:GAZE_GPU_MODE = "tab"` before running and close the worker tabs when complete.

Use `--device cpu` or `--device gpu` for a single run. The benchmark reports GPU failure directly, compares direction availability at matching timestamps and prints the median angular difference between backends. Agreement between backends does not measure accuracy. A CPU time divided by GPU time above 1 means the GPU run completed faster.

## Local data and development

The app serves the original file on loopback. SQLite projects under `%LOCALAPPDATA%\Gaze Review\projects` store measurements, the source path and review settings. Keep videos, annotations, exports and project databases private. Setup needs the Internet. For an offline review, disconnect after setup. Use `app.py --video` for a startup recording or `--data-dir` for another storage location.

After setup, run these checks from the repository root. The JavaScript tests require a recent Node.js installation. Node is optional for normal review.

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
node --test
```
