# Gaze Review 0.3.9 | Clinician review on Windows

**Save protection.** See [Backup and recovery](RECOVERY.md) for verified SQLite generations, encrypted browser retries, second-drive setup and offline recovery.

This release adds a separate Hebrew player and editing service to the v0.2.31 annotation-review detector. The workstation is responsible for analysis, video preparation and saving. The reviewer uses a browser. No model runs on the reviewer's machine. Nothing is automatically published when the application is installed or started.

## Team review

Use **Start-Clinician.cmd** on the host. Each person signs in with their own Google account. The host assigns recordings to a common queue and controls membership locally. No invitations are sent by the launcher.

| Role | Review permissions |
| --- | --- |
| Clinician | Review and edit the clinician's findings for every active video. Existing single-reviewer decisions stay here. |
| Supervisor | Start with an independent review. Open any other review and enable editing for a specific clip. |
| Owner | Same full review permissions as the supervisor. Only this account can enter the private team rehearsal. |

1. Stop any previous review server and Funnel first, in the order described [below](#outside-connection-test). Back up the host data before upgrading. Run the analysis and review applications from the same release.
2. With Tailscale connected on the host, select **10** (or run `.\Start-Clinician.cmd team`). Follow steps 1 and 2 of [Google setup](#rehearse-google-sign-in) using the callback printed by option 10. Select the downloaded Web client JSON. At the account prompt paste the three primary Google addresses separated by spaces in the order **clinician supervisor owner**. Check the displayed roles and confirm. The launcher saves the configuration locally and exits.
3. Choose **11** (`.\Start-Clinician.cmd owner-test`). Follow the [Funnel steps](#outside-connection-test) and open the printed site in a private browser window. Only the owner account can sign in. The temporary queue contains one generated video. Change a decision in **הבדיקה שלי**, switch to **בדיקת הקלינאית**, and check that the decision is independent. Test the edit control, refresh and check that editing is locked again. Stop Funnel and then the server. No real video, account pin or decision is used or changed.
4. When ready, use **8** to test all configured accounts on a generated video. Test denial with a separate unlisted account. Use **5** for the real queue only after checking the permitted accounts and all active clips. The queue includes clips added during a session. Starting the server never sends an email.

The review selector is visible only to the supervisor and owner. **הבדיקה שלי** opens the signed-in user's own decisions. Selecting another review initially allows viewing only. Choose **הפעלת עריכה** and confirm to edit that review under your own identity. Choose **חזרה לצפייה** to lock it again. Changing clips, switching reviews or refreshing also restores view mode for other people's reviews. Finishing or reopening one review does not affect the others. Refresh to see changes made in a different browser.

To remove supervisor access, stop Funnel and the server, rerun **10** with a dash in the supervisor position and confirm the list. To return to a single clinician, use **4**. Restarting ends all existing sessions. Each real Google identity is pinned separately at first login. Removing a role preserves its pin and saved work. Use a separate data directory to assign another person to a pinned role. **3** still opens the clinician review on the host and makes real changes.

## Demo without a Google client

Double-click **Start-Local-Demo.cmd** on the workstation. This is option **1**. A browser opens on this computer with a generated clip and six sample findings. The first launch needs Python 3.12 and internet access for package installation. No Google account or public tunnel is required. Keep the terminal open.

For a short walkthrough, jump to **P03** at 15.2 seconds. On **P02**, choose **דחייה**, select **האירוע לא התרחש** and press **שמירת הדחייה**. Choose **הוספת אירוע**, enter a start and end time, and press **שמירת סימון**. Wait for **✓ טיוטה נשמרה**, refresh the same tab and check both changes. Ctrl+C stops the demo and discards the temporary data. The clip demonstrates the review workflow. It cannot establish detector accuracy.

## Rehearse Google sign-in

Double-click **Start-Google-Test.cmd** (option **9**). Leave Tailscale connected on the workstation. Use this when you want to test with your own account before the clinician is available. It never loads the assigned reviewer configuration or live queue. It keeps the client settings in memory for one run. The identity pin, generated clip and test decisions live in a temporary folder.

1. In the [Google Cloud console](https://console.cloud.google.com/), select the project. For a new app set up [Google Auth Platform](https://console.cloud.google.com/auth/overview) with your app name and contact email. Choose External if the reviewer is outside your organization. Keep the project in Testing during rehearsal.
2. Create one **Web application** on the [Clients page](https://console.cloud.google.com/auth/clients). Copy the exact address printed by the launcher into **Authorized redirect URIs**. Include the port and `/callback` without an extra trailing slash. Leave JavaScript origins empty. Download the JSON when the secret is displayed and keep it private outside this repository. Use the same file later for option **4** or **10**.
3. Select that JSON and enter your own primary Gmail or Google Workspace address. The launcher checks the callback and the local signed-out routes. Wait for **Synthetic test only**. Resolve any startup error before publishing anything.
4. [Start the dedicated Funnel](#outside-connection-test) after checking that port 8443 is free. Open the printed reviewer address in a private browser window. This address ends in `/`. The callback address is for Google only.
5. Sign in and try the walkthrough above. Check the host terminal for acceptance, a video request, a saved edit and a read of the saved revision. Check actual playback and the visible edit in the browser. Sign out, then try another Google account in a fresh private window. The host prints a separate confirmation only for a verified but unapproved address. An incomplete login does not count as a successful rejection test.
6. Stop Funnel first and confirm the route is gone. Stop the test server second. Do not leave a public route pointing at an unused port.

For a single reviewer, run **4** with the same client JSON and the clinician's primary Google address, then **8** for a separate generated test. Verify access with the clinician, denial with your own account and no access while signed out. Option **5** starts the real queue only after you confirm the approved account and list. A personal rehearsal never authorizes a real reviewer.

## First run

1. Use a 64-bit Python 3.12 installation on the host. Open **Start-Clinician.cmd**. The first run installs a separate environment in `.venv-clinician`. Keep the terminal open while using the browser.
2. Choose **1**. A temporary 20-second test pattern with simulated program and AI findings opens locally. Try adding a missed event, editing an existing one and rejecting one. Refresh the page to check persistence. This practice data is discarded when you stop the process.
3. Press Ctrl+C to stop the practice session. Repeat the command with option **2** for a remote test. Use only synthetic material until you have tested the outside connection and permissions.

## Outside connection test

On the host, connect Tailscale. Choose **2**. The launcher reads the host's full MagicDNS name. This test uses an isolated temporary folder, a single-use link that expires in 15 minutes, and a generated 720p video targeting 16 Mbps. Its decisions are for testing only. The private review folder is never loaded in this mode.

Open a separate **Administrator PowerShell** on the host. Check that port 8443 has no other Tailscale service or published paths using `tailscale serve status` and `tailscale funnel status`. If the port is in use, stop here and keep the existing service intact. Once the test server prints its address, run

```powershell
tailscale funnel --https=8443 http://127.0.0.1:8765
```

Follow the Tailscale prompt if it asks you to enable Funnel, MagicDNS or HTTPS. Check that the public hostname and port match the address the launcher printed. Use the full link from **Start-Clinician**, including the part after the #. Paste it directly into a browser on another network with Tailscale off. Try a mobile hotspot, play for 20 seconds, jump between marks and save a correction. This measures the path through Funnel, which has its own bandwidth limits.

Stop the foreground Funnel first with Ctrl+C. Run `tailscale funnel status` and verify the 8443 route has stopped. Then stop the review server with Ctrl+C. Use a fresh test session for another test link. Do not reuse the private invite outside testing. Never target the developer app, a filesystem folder, or local preview port 8766 with Funnel. Only the dedicated review service on 8765 belongs behind Funnel.

## Batch queue

1. On the analysis PC launch **Run-Gaze-Review.cmd** and choose **Batch queue** beside **Open video**. You can do this before opening any video. The counts show the active clinician queue and saved projects separately. Both applications must use the same data directory.
2. Click **Load AI annotations** and select the combined visual annotations JSON once (schema 1.0, including dataset revision 2.1). Each recording needs a unique numbered label such as `Demo_2` and a unique original SHA-256. If you loaded the combined file for a single recording in this tab, the batch list already has it.
3. For **Locate original**, click **Find originals** to search `C:\GazeData\Videos` or **Choose folder** to search another folder. Subfolders are included. Matching uses file contents, so names may change. A re-encoded copy requires matching annotations. Searching leaves projects and assignments unchanged.
4. Check the selected demos. Click **Add all missing** or clear individual checkboxes and use **Add selected**. Confirm the numbers. **Each successful addition becomes available to approved reviewers during a live session.** Only include recordings approved for that audience.
5. Keep the analysis tab open. The app opens recordings in order using **Near camera** and recommended settings. This clears temporary calibration windows. It reconnects moved files, reuses compatible measurements, runs missing analysis, checks duration and frame count, and prepares playback locally. If optional scene models are absent, the table flags recordings that used standard analysis. A failed required check leaves that recording out of the queue.
6. Check the result for each demo. **Stop after this demo** keeps completed additions. You can run the batch again to finish the rest. When you return to the 0.3.9 clinician tab, the list updates without interrupting playback. If an edit is in progress or an older tab is open, save the edit and press **Ctrl+R**. Choose option **3** in **Start-Clinician.cmd** to open the real queue locally.

**Already queued** and **Withdrawn** stay untouched, including all reviewer decisions. A conflicting demo number is blocked. For **Queued · check playback**, check the saved copy before trying the single-video workflow. Playback verification checks the saved path, size and modification time. A batch never replaces an existing snapshot or restores a withdrawn recording. Use **Refresh** to check for changes by another tab.

## Select recordings on the workstation

1. Start **Run-Gaze-Review.cmd** in this release. It opens the existing local analysis interface. Use the normal analysis setup, including optional research models as needed. If your installation uses a custom data directory, pass the same `--data-dir` to both Python entry points.
2. Open an original recording. If the local browser cannot play HEVC, click **Prepare browser playback** after the error. The analysis still reads the original recording.
3. Under **Compare annotations**, choose **Load AI annotations** immediately and select the same combined `gaze-visual-annotations` JSON for each recording. Schema 1.0 and dataset revision 2.1 are supported. The file is matched by the original video hash. The tab retains its observations during analysis. Check the status below the buttons. The comparison waits for face, arm and scene processing, matching duration and frame count, and the **Near camera** reference. Click **Use Near camera** if prompted. Changing videos clears the single-video comparison. The batch list retains the combined file until you clear the annotations or reload the page.
4. Check the two finding counts. Choose **Add to clinician queue**. Wait for the confirmation before changing videos. A clean H.264 MP4 with short keyframe intervals and source audio, when present, is prepared locally. The original and its analysis remain separate. No technical overlays or Excel exports are used.
5. Repeat for each approved video. Only queued clips are available. **Withdraw video** removes the clip from the active list. You can also use option **6** to list and withdraw a clip. Already received or buffered frames cannot be recalled. Return to the review tab to see newly assigned clips.
6. Option **3** opens the real queue on this computer only. **Edits made here are real decisions** identified as local. Use option 1 to practise. A local sign-in link works once. Restart the service to generate a new link.

## Arm and side-view checks

The Arms percentage covers several passes. The timestamp indicates progress within the current pass. A new pass starts at the beginning of the recording.

| Indicator | What is happening | What to do |
| --- | --- | --- |
| 0–89% | The program is measuring poses. | Keep the analysis tab open. You can select the JSON now. |
| 90–94% | The program is checking arm extension. | Watch the timestamp. |
| 95% | The program is verifying possible reaches. | Let this step finish to retain the reach results. |
| 96–98% | Up to four CPU workers check facial expressions from the side with the full set of retries. | Watch the timestamp and the percentage within this pass. Each overall percentage covers about a third of the pass. |
| 99% | The program is saving results or waiting for the face track. | Wait for the summary. |

The side-view check runs when a stable reclined subject can be calibrated. It keeps the original 100 ms sampling cadence, up to seven rotations per view, adaptive retries and two-face checks. Independent image evaluations run concurrently. Head tracking consumes the original view in timestamp order before assigning any tracked retry windows. The interval rules, coverage and markers are unchanged. Set `GAZE_PROFILE_WORKERS=1` before launching for serial operation.

A failed parallel worker triggers one complete serial retry. The app requests a fresh check when an older saved check was skipped or failed. If the retry also fails, the queue stays locked for that recording. Run **Update arm tracking** after fixing the error. Existing assigned videos and clinician decisions are preserved.

### Comparing GPU and CPU results locally

After a full side-view run, select **Compare side-view GPU** under **Compare annotations**. A cached full run can also be tested. The button appears for a calibrated view with a completed expression pass. When the automatic selection chose the whole frame, check the infant body and head regions before reanalyzing.

The trial runs the same face model, two-face identity check, crops, expression channels and score thresholds in a dedicated local WebGL worker. It uses the saved regions. Older runs may need a fresh CPU reference first. The local page shows the reported graphics adapter, elapsed times, sample counts, candidate counts, event timing and coverage agreement. It compares the complete profile summary and a digest of the per-sample outputs after the detector's normal rounding. Matching event counts alone do not qualify as an exact match. A run without any usable expression measurements is inconclusive.

The comparison never replaces saved measurements or sends a video to the clinician queue. A missing hardware delegate, a software renderer or a worker failure leaves the CPU results intact. The timings include worker startup and may vary with other workloads or frame caching. A single successful comparison cannot establish agreement on other clips.

## Set up remote access once

Options **4** and **10** print the same HTTPS redirect URI as **9**. Reuse your downloaded client JSON if the address matches, or follow [the setup steps](#rehearse-google-sign-in). The app requests only OpenID and email. Google [allows basic identity requests](https://support.google.com/cloud/answer/15549945) from accounts outside the test user list. The server checks the approved address and the verified Google identity.

Return to the terminal, press Enter, select the downloaded JSON and enter the approved Gmail or Google Workspace addresses as prompted. The reviewer needs an existing Google-hosted account. A third-party email registered with Google without Workspace verification will be denied. Configuration stays in the host's private profile. Protect the original client JSON and the host data folder. Do not put them in Git or send them to the reviewer.

1. Close practice and local preview sessions. Use **8** for the first Google-protected test with a generated clip. For real sessions choose **5**, check all approved accounts and the full queue, and confirm the selection. All active clips are available to every approved account, including clips added while running.
2. Start the same foreground Funnel command in a separate Administrator PowerShell window. Send the reviewer only the HTTPS web address printed by option 8 or 5. No fragment or secret is needed. The web address is public. Authentication and server-side authorization protect the data.
3. Open the URL in a private browser window without signing in. Confirm the login page appears and that `/videos` returns a sign-in error. Verify that an unlisted Google account is refused. Verify access with the assigned reviewer on the generated video in option 8. Stop the test before switching to option 5.
4. Keep the host awake. Stop Funnel first and then the server when finished. A restart ends existing sessions. Sign-in expires after one idle hour or eight hours total. Google account identity is pinned after the first successful authorized login. A different reviewer or experiment should have a separate data directory.

This software cannot prevent screen capture or copying by an authorized browser. Review access, retention, backups, protected host storage and participant consent with the project owner before remote review of identifiable recordings. The host stores ordinary local files. Restrict access to the operating system account and protect its disk and backups.

## Reviewer controls

Use the video selector or arrows at the top to change clips. Blue marks come from the program, purple from the visual AI reference. Click an event's title or a timeline mark to jump to it. Use the filter to isolate a behavior. Play speed and frame controls sit below the unobstructed picture.

| Control | Effect |
| --- | --- |
| אישור | Accept the finding at the original times. Accepting an absent or unclear observation retains its status without adding a positive event. |
| דחייה | Select a reason and save the rejection. The original stays available for audit and undo. |
| עריכה | Change the event type, start or end. Select the corresponding second-source entry only if both describe the same movement. |
| הוספת אירוע | Add a missed event. Pause at the start, select the type, advance to the end and click סיום כאן. |
| התחלה כאן / סיום כאן | Set either boundary from the player. Seconds with three decimal places can also be typed. Use I and O outside text fields. |
| רגע בודד ללא משך | Mark an instant without inventing a duration. |
| שמירת סימון | Commit the interval or point. Wait for טיוטה נשמרה. Only submitted edits survive a reload. |
| ביטול החלטה / ביטול האיחוד | Reset a decision, or split a paired correction back into its original findings. |
| סיום בדיקת הסרטון | Finish when all suggestions have decisions and all overlaps and contradictions are resolved. Reopening removes the clip from all three validated exports. |

For an uncertain or absent source row use Edit to specify a positive finding. A single click on Agree only confirms the displayed status. Use one linked correction for a movement detected at slightly different times by the two sources. A linked correction counts as one marking with both source IDs. When both accepted sources agree exactly, one event retains both source IDs.

## Rejection reasons

Choose **דחייה**, check the original source and time, select one reason, then press **שמירת הדחייה**. There is no default choice. When **לשמור רק את זה** discards an automated marking, check the green summary of the retained marking and press **שמירת ההכרעה**. Cancelling leaves both markings unchanged. Removing a manual entry requires no automated rejection reason.

| Choice | Saved reason | When to use it |
| --- | --- | --- |
| האירוע לא התרחש | `no_event` | The indicator was absent throughout the original interval or at the marked point. This is the only choice that supplies a negative example. |
| תזמון שגוי | `wrong_timing` | The behavior occurred at a different time. If the correct time is known, use **עריכה** to save it. |
| סוג אירוע שגוי | `wrong_type` | The source identified the wrong behavior. Use **עריכה** to record a known correction. |
| סימון כפול של אותו אירוע | `duplicate` | Another marking already describes the event. |
| אין מספיק מידע חזותי להכרעה | `insufficient_evidence` | The view is obscured, off camera or too uncertain to judge. |
| הקביעה המקורית שגויה | `incorrect_status` | The source marked the observation as absent, unclear or possible and the reviewer disagrees. This choice replaces **האירוע לא התרחש** for these statuses. |

Use **שינוי סיבה** to amend a rejection. A linked pair shares one decision. Split the pair with **ביטול האיחוד** if the two predictions deserve different reasons. Decisions from earlier releases keep their original meaning. Rejections without reasons stay unclassified and produce no negative examples. To classify one, reopen the review if needed, select **הוספת סיבה**, save and finish again.

An accepted, corrected or manually added positive event cannot share even one millisecond with a **האירוע לא התרחש** decision for the same indicator. The dialog disables that reason when the positive is already present. If a later edit creates a contradiction, the warning beside Finish links to the conflicting rejection. Check the evidence and change the reason or the positive event before finishing.

## Resolving overlaps

1. **שמירת סימון** saves a draft. **סימונים לבדיקה** lists automated suggestions awaiting a decision. Every AI and program suggestion still needs a decision, even when the sources agree.
2. **התאמה בין מקורות** marks agreement. For example, the AI, program and reviewer may mark the same AU6 interval. Accepting both suggestions leaves one approved event with all three source IDs. A manual addition alone never accepts an automated suggestion.
3. **בדיקת התנגשויות** opens only conflicts. For overlapping AU6 intervals of 2.000–4.000 s and 2.500–4.500 s, select **לשמור רק את זה** and record the rejection reason, or choose **עריכה** to set precise times. To correct both original suggestions together, link the other pending source under **אותו אירוע במקור השני**. An incorrect manual entry can be removed and restored. No source wins by default.
4. Finish with **סיום בדיקת הסרטון** after resolving conflicts, contradictions and unanswered suggestions. The server also checks hidden rows.

| Case within a single review | Result |
| --- | --- |
| AU6, AU12, synchrony, possible smile, full smile and other compatible indicators | Keep each indicator and its timing independently. No pair confirmation. |
| Two positive observations of gaze toward the camera and away | Resolve the contradictory direction or adjust their boundaries. |
| Same indicator, overlapping times, different sources | Exact start and end plus compatible status means agreement. A different start or end requires review. An absent or unclear observation cannot agree with a positive event. |
| Same indicator and same source | Check for a duplicate, including identical intervals. A linked correction represents both original sources. |

Intervals include the start and exclude the end. Adjacent intervals are separate. A point intersects an interval containing its timestamp and agrees only with an identical point from a different source. Benchmark tolerances do not apply. Corrections replace their original times for these checks. Rejections drop out of the pair list but explicit negative contradictions still block completion. Reviews by different roles remain independent.

Historical **confirmedPairs** remain in saved data for compatibility. A previously approved simultaneous gaze and away pair now needs review and can return a completed clip to draft status. Existing decisions are preserved. Compatible pairs require no further action.

When upgrading, save your work, stop Funnel and both applications, then run both applications from this release and reload the review page. Older reviews marked complete with pending suggestions or conflicts appear as editable drafts with their decisions preserved. The server rechecks every finish request, including requests from older tabs.

## Saved results and recovery

The default directory is `%LOCALAPPDATA%\Gaze Review\clinician`. Starting the review service or saving a change regenerates four private JSON files from SQLite. Each file is replaced atomically. Wait for a successful save and check that all four `snapshotId` values match before combining files. If they differ, retry the save or restart the service and read the files again.

The three validated exports include only active, explicitly finished primary clinician reviews with no pending decisions, unresolved overlaps or contradictions. Each video carries the clip hash, alias, revision, detector and AI versions, frame count and duration. Reopening or withdrawing removes that clip from all three on the next successful export. Independent supervisor and owner reviews stay separate.

- **`validated-markers.json`** contains positive `events` with their `sourceIds` for future searches. An empty list means there are no approved positive markers. Unassessed time stays unlabeled.
- **`validated-negatives.json`** contains `examples` of confirmed false positives from AI (`Visible` or `Likely`) and program (`Marked`) predictions. Overlapping negatives for the same indicator share a single window. Each original prediction retains its ID, source, status and exact timing under `predictions`. Adjacent windows remain separate. Apply a negative only to its indicator and time window.
- **`validated-corrections.json`** pairs original `predictions` with one `corrected` event. Each prediction lists changes to type, timing or status. A linked edit preserves both sources. An unchanged single prediction, an acceptance or a nearby manual addition creates no correction. The corrected event also appears in the positive markers and should be counted once.
- **`reviews.json`** contains the current decisions and drafts. Inspect `decisions`, `pendingIds`, `overlapCount`, the first unresolved `overlaps` and corresponding `overlapKinds`, `agreementIds`, legacy `confirmedPairs`, `negativeConflicts`, `dismissedManual` and `readyForUse`. A rejection records its `reason` and, where applicable, the `keptId` selected during overlap resolution.

The negative and correction exports omit videos with no applicable examples. Nothing here triggers model training or changes detection thresholds.

Do not save edits into the generated JSON. The SQLite database is authoritative. If a viewer locks the file, close it and click Retry. A repeated request carries the same operation ID. A conflict blocks overwriting newer changes. Review the pending operation before discarding it. Submitted changes awaiting confirmation can be recovered in the same browser when encrypted storage is available. Keep the tab open until the server confirms the save.

Each entry in `reviews.json` under `videos` contains the clip hash, anonymous alias, source frame count, duration, detector and AI versions, source records, coverage, decisions, manual entries, pending IDs, human events, status and revision. Coverage values use the order AI, program. Timing is in integer milliseconds with inclusive start and exclusive end. A null end indicates an instant. The final positive intervals are in `humanEvents`, with `sourceIds` linking to the original entries. Exclude pending and unassessed observations from scoring. Draft and withdrawn reviews have an empty `humanEvents` array. This clinician file has its own schema and does not overwrite or substitute for the AI input JSON.

The original fields on each video still describe the clinician review. The optional `additionalReviews` object contains separate `supervisor` and `owner` entries after their first edits. Each entry has independent decisions, manual events, pending IDs, resolved human events, completion and revision. All reviews reference the same source observations. The `review_history` view in `review.sqlite3` includes the original operation, timestamp and signed-in reviewer, plus `review_role` (which review changed) and `actor_role` (who made the change). Older records remain clinician decisions with no recorded actor role.

Re-adding an identical snapshot preserves decisions. A changed snapshot for the same recording is refused to keep decisions attached to the right detector run. Use a separate data directory for another experiment. Withdrawing a recording preserves the review and the playback copy on disk. Securely back up the data folder with both applications closed. If moving to another machine, prepare and queue the same originals again to reconnect playback paths.

## Verification

Run `python -m unittest discover -s tests -p test_rejection_examples.py`, `python -m unittest discover -s tests -p test_adjudication.py`, `python -m unittest discover -s tests -p test_clinician.py` and `python -m unittest discover -s tests -p test_google_rehearsal.py` in the review environment. The older detector tests need the analysis environment. The browser regression suite runs with `node --test tests/*.test.mjs`. No Google credentials or video recordings are used by the unit tests.

Official references include [Tailscale Funnel](https://tailscale.com/docs/features/tailscale-funnel), the [Funnel command](https://tailscale.com/docs/reference/tailscale-cli/funnel) and [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect).
