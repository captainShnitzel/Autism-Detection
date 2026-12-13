# Gaze Review v0.2

Open an original recording to automatically mark estimated gaze disengagements across the full clip. Click an event in the table or a point on the timeline to seek in the same video. The overlay shows the estimated gaze state and the tracked eye landmarks.

## Start on MERCURY

1. Extract the ZIP into a new writable folder. Use your 64-bit Python 3.14 installation and Edge or Chrome. Python 3.12 and 3.13 also work with the pinned packages.
2. Double-click `Run-Gaze-Review.cmd` while online for the first launch. The launcher installs MediaPipe, PyAV and their dependencies into `.venv`, then downloads and verifies Google's Face Landmarker model. Keep the console open while using Gaze Review. If the browser needs the address, use the local address printed in the console.
3. Select **Open video** and choose the original recording, or paste its path into the path field. Analysis starts automatically and reads the whole clip. A completed track is saved for subsequent opens.
4. Use **Gaze reference** if the caregiver is off to a known side of the camera. The default is **Near camera**. A change in reference updates the results from the saved measurements.
5. Click a detected event to inspect the estimated timestamp. The orange markers on the timeline show when the detector placed each disengagement. Use **Show overlay** to toggle the landmarks and gaze label.

You can also run `Setup-Face-Analysis.cmd` separately. It displays installation diagnostics and the installed package versions. From a terminal, use `python app.py` with the interpreter in `.venv`. The `--video` option opens a recording on launch and `--data-dir` chooses a project storage location.

## How the estimate works

The analyzer combines MediaPipe's head pose and iris landmarks to estimate a direction relative to the camera. The reference presets are approximate target directions in the displayed video. The camera-relative reference assumes the target stays in roughly the same direction during the clip.

The detector marks a disengagement at the start of a sustained, observable change from toward the reference to away from it. A missing track, unreliable eye landmarks or a gap in source timestamps can produce an uncertain span. Only adjacent toward and away spans produce a disengagement event.

The estimates depend on eye visibility, subject tracking and the chosen reference. A caregiver outside the frame has to be in a known camera-relative direction for the estimates to refer to that person. The demo is a workflow check. Reference annotations across recordings are needed to measure timing accuracy and false and missed detections.

## Measurements and CSVs

| Output | Definition |
|---|---|
| Events CSV | Each estimated disengagement's timecode, the scorable away interval that follows, and the reference used |
| Intervals CSV | Toward-reference intervals with original source timecodes, duration, observed onset and end reason |
| Summary CSV | Whole-clip duration, scorable and uncertain time, gaze time, looks started, disengagements and clip average |
| Rolling rate CSV | Interruption rate and supporting counts and gaze seconds for each rolling window |

The interruption rate is disengagements per minute of observed gaze. The rolling rate starts with the available footage and uses a 15-second window by default. Scorable coverage is the share of the recording for which the detector placed gaze toward or away from the reference. Rates are blank when there is zero observed gaze time.

## Local files

Projects are stored under `%LOCALAPPDATA%\Gaze Review\projects` as SQLite files on Windows. The app reads the original video and serves the interface at a local loopback address. A file reopened from a different location is matched by its content fingerprint. An older project's tracked landmarks are refreshed for automatic analysis when it first opens in v0.2.

The ZIP includes the complete app source and launcher scripts. The Python server starts in `app.py`, landmark processing runs in `face_analysis.py` and `gaze_features.py`, and the detector and interface are in `web/`.
