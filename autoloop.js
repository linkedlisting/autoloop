// ==UserScript==
// @name         Auto-Scaler (top & bottom) 3
// @namespace    http://tampermonkey.net/
// @version      7.87
// @downloadURL  https://raw.githubusercontent.com/linkedlisting/autoloop/main/autoloop.js
// @homepageURL  https://github.com/linkedlisting/autoloop
// @description  Auto-fit images/videos. Persistent loop chapters with per-loop speed and zoom, Shift+click a timeline loop range to switch to it, draggable transparent timeline, Shift+wheel frame stepping, and F5 reset that preserves loop chapters.
// @match        *://*/*
// @match        *://*/*.jpg
// @match        *://*/*.jpeg
// @match        *://*/*.png
// @match        *://*/*.gif
// @match        *://*/*.webp
// @match        *://*/*.bmp
// @match        *://*/*.mp4
// @match        *://*/*.webm
// @match        *://*/*.ogg
// @match        *://*/*.mov
// @match        *://*/*.avi
// @match        *://*/*.mkv
// @match        file://*/*
// @match        file://*/*.jpg
// @match        file://*/*.jpeg
// @match        file://*/*.png
// @match        file://*/*.gif
// @match        file://*/*.webp
// @match        file://*/*.bmp
// @match        file://*/*.mp4
// @match        file://*/*.webm
// @match        file://*/*.ogg
// @match        file://*/*.mov
// @match        file://*/*.avi
// @match        file://*/*.mkv
// @run-at       document-end
// @grant        GM_getValue
// @grant        GM_setValue
// ==/UserScript==

(function () {
    "use strict";

    // Check if this is the first run
    const isFirstRun = sessionStorage.getItem('imageAutoScalerReloaded') !== 'true';

    // Height (in real screen px) of the bottom strip of a video that belongs to the
    // native control bar. Clicks in this strip are left to the player.
    // Chrome's bar is ~40px, Firefox's ~45px -> adjust if needed.
    const CONTROLS_ZONE_PX = 56;

    // Seconds to skip with Left/Right while the overlay is hidden
    const SEEK_STEP = 10;

    // Seconds to skip with Shift + Left/Right
    const SEEK_STEP_SHORT = 5;

    // Minimum time between seeks while the key is held down (ms)
    const SEEK_REPEAT_MS = 300;
    let lastSeekTime = 0;

    // Volume: start value when a video is opened, and step for Arrow Up/Down (0..1)
    const VOLUME_START = 0.1;
    const VOLUME_STEP = 0.05;
    const DOUBLE_PRESS_MS = 300; // Ctrl+Left/Right twice = volume 0 / max
    let lastVolumeKey = "";
    let lastVolumeKeyTime = 0;

    // Playback speed via mouse wheel: step, limits, and minimum time between
    // changes (ms; keeps touchpads, which fire many wheel events, controllable)
    const SPEED_STEP = 0.1;
    const SPEED_MIN = 0.1;
    const SPEED_MAX = 2;
    const SPEED_WHEEL_MS = 70;
    let lastSpeedTime = 0;

    // On opening a video it plays this long (ms), then pauses
    const PREVIEW_MS = 100;

    // Minimum time between frame steps while , or . is held down (ms)
    const FRAME_REPEAT_MS = 22; // lower repeat interval for faster held-key frame stepping

    // Hold V, middle mouse button or Alt+Shift+Right: temporary playback speed while held
    const BOOST_RATE = 2;
    const BOOST_RATE_SHIFT = 4; // Shift + V / middle mouse, both directions

    // How long the key map (B) stays on screen (ms)
    const KEYMAP_MS = 8000;

    //-------------------------------------------------------
    // Detect if page contains only a single image or video
    //-------------------------------------------------------
    let media = null;
    let isVideo = false;

    if (document.body.children.length === 1) {
        const child = document.body.children[0];
        if (child.tagName === "IMG") {
            media = child;
            isVideo = false;
        } else if (child.tagName === "VIDEO") {
            media = child;
            isVideo = true;
        } else if (child.tagName === "A") {
            const imgs = child.getElementsByTagName("img");
            const vids = child.getElementsByTagName("video");
            if (imgs.length === 1) {
                media = imgs[0];
                isVideo = false;
            } else if (vids.length === 1) {
                media = vids[0];
                isVideo = true;
            }
        }
    }

    // Some browsers wrap a directly opened remote media file in extra document
    // elements. If the response itself is an image/video resource (or its URL
    // has a known media extension), accept exactly one media element anywhere
    // in the document. Ordinary web pages with one incidental image stay alone.
    if (!media) {
        const directMediaType =
            typeof document.contentType === "string" &&
            /^(image|video)\//i.test(document.contentType);
        const mediaPath = (() => {
            try { return new URL(location.href).pathname.toLowerCase(); }
            catch (_) { return location.pathname.toLowerCase(); }
        })();
        const directMediaExtension =
            /\.(?:avif|bmp|gif|jpe?g|png|webp|apng|tiff?|mp4|m4v|webm|og[gv]|mov|avi|mkv|mpeg|mpg|3gp)$/i
                .test(mediaPath);

        if (directMediaType || directMediaExtension) {
            const candidates = document.querySelectorAll("img, video");
            if (candidates.length === 1) {
                media = candidates[0];
                isVideo = media.tagName === "VIDEO";
            }
        }
    }

    if (!media) return;

    //-------------------------------------------------------
    // Persistent settings (localStorage)
    // Saved per media page, so loops and preferences survive reloads,
    // closing/reopening tabs, and browser restarts on the same origin.
    //-------------------------------------------------------
    // Each media URL gets its own persistent settings record, including standalone pictures.
    const PERSIST_KEY = "autoScalerState:v3:" + encodeURIComponent(location.href.split("#")[0]);
    // Images get a second view-state key based on the image resource itself,
    // rather than the containing page URL. This keeps zoom, pan and constraint
    // preferences attached to the same image when it is opened through a
    // different page or URL wrapper.
    const IMAGE_VIEW_PERSIST_KEY = !isVideo
        ? "autoScalerImageView:v1:" + encodeURIComponent((media.src || media.currentSrc || location.href).split("#")[0])
        : null;
    let storedState = null;
    const hasViolentmonkeyStorage =
        typeof GM_getValue === "function" && typeof GM_setValue === "function";

    const parseStoredState = value => {
        if (value && typeof value === "object") return value;
        if (typeof value === "string" && value) {
            try { return JSON.parse(value); } catch (_) {}
        }
        return null;
    };

    let managerState = null;
    let localState = null;

    // Read both copies. A save is written to both stores, so select whichever
    // has the newest timestamp instead of always allowing a stale manager copy
    // to override newer mode/selection settings from the page backup.
    if (hasViolentmonkeyStorage) {
        try {
            managerState = parseStoredState(GM_getValue(PERSIST_KEY, null));
        } catch (error) {
            console.warn("Auto-Scaler: unable to read Violentmonkey storage", error);
        }
    }
    try {
        localState = parseStoredState(localStorage.getItem(PERSIST_KEY));
    } catch (error) {
        console.warn("Auto-Scaler: unable to read local saved settings", error);
    }

    const managerSavedAt = Number.isFinite(managerState?.savedAt) ? managerState.savedAt : 0;
    const localSavedAt = Number.isFinite(localState?.savedAt) ? localState.savedAt : 0;
    storedState = localState && localSavedAt > managerSavedAt
        ? localState
        : (managerState || localState);

    // Restore image view preferences from a resource-specific record. Prefer it
    // when it is at least as new as the page record, while filling any missing
    // fields from an older image record for backward compatibility.
    if (IMAGE_VIEW_PERSIST_KEY) {
        let managerImageViewState = null;
        let localImageViewState = null;
        if (hasViolentmonkeyStorage) {
            try {
                managerImageViewState = parseStoredState(GM_getValue(IMAGE_VIEW_PERSIST_KEY, null));
            } catch (error) {
                console.warn("Auto-Scaler: unable to read saved image view", error);
            }
        }
        try {
            localImageViewState = parseStoredState(localStorage.getItem(IMAGE_VIEW_PERSIST_KEY));
        } catch (error) {
            console.warn("Auto-Scaler: unable to read local image view", error);
        }

        const managerImageViewSavedAt = Number.isFinite(managerImageViewState?.savedAt)
            ? managerImageViewState.savedAt : 0;
        const localImageViewSavedAt = Number.isFinite(localImageViewState?.savedAt)
            ? localImageViewState.savedAt : 0;
        const imageViewState = localImageViewState && localImageViewSavedAt > managerImageViewSavedAt
            ? localImageViewState
            : (managerImageViewState || localImageViewState);

        if (imageViewState) {
            const imageViewFields = [
                "viewMode", "constraintsEnabled", "constraintMode", "constraintModeAll",
                "lastConstraintMode", "constraintsFree", "savedConstraintsEnabled",
                "savedConstraintModeAll", "zoom", "panX", "panY", "viewCenterX", "viewCenterY"
            ];
            const pageSavedAt = Number.isFinite(storedState?.savedAt) ? storedState.savedAt : 0;
            const imageSavedAt = Number.isFinite(imageViewState.savedAt) ? imageViewState.savedAt : 0;
            const imageViewIsNewer = imageSavedAt >= pageSavedAt;
            const mergedState = { ...(storedState || {}) };

            for (const field of imageViewFields) {
                if (imageViewIsNewer || typeof mergedState[field] === "undefined") {
                    if (typeof imageViewState[field] !== "undefined") {
                        mergedState[field] = imageViewState[field];
                    }
                }
            }
            if (imageViewIsNewer) mergedState.savedAt = imageSavedAt;
            storedState = mergedState;
        }
    }

    // Migrate whichever copy was newest into Violentmonkey storage.
    if (storedState && hasViolentmonkeyStorage &&
        (!managerState || localSavedAt > managerSavedAt)) {
        try {
            GM_setValue(PERSIST_KEY, storedState);
        } catch (error) {
            console.warn("Auto-Scaler: unable to migrate saved settings", error);
        }
    }

    let persistTimer = null;
    let lastPlayheadSaveAt = 0;

    function savePersistentState() {
        const state = {
            version: 5,
            savedAt: Date.now(),
            loops: Array.isArray(sectionLoops) ? sectionLoops.map(loop => ({
                id: loop.id,
                start: loop.start,
                end: loop.end,
                speed: loop.speed,
                zoom: loop.zoom,
                sequenceSelected: loop.sequenceSelected === true
            })) : [],
            selectedLoopId,
            sectionLoopsEnabled: sectionLoopMode !== "off",
            sectionLoopMode,
            sectionLoopModeUserSet,
            sectionLoopModeManual,
            pendingLoopStart,
            overlayOn,
            nativeLoop: isVideo ? media.loop : null,
            playbackRate: isVideo ? media.playbackRate : null,
            volume: isVideo ? media.volume : null,
            muted: isVideo ? media.muted : null,
            currentTime: isVideo ? media.currentTime : null,
            // Persist the complete view and constraint configuration too.
            viewMode: mode,
            constraintsEnabled,
            constraintMode,
            constraintModeAll,
            lastConstraintMode,
            constraintsFree,
            savedConstraintsEnabled,
            savedConstraintModeAll,
            zoom,
            panX,
            panY,
            // Store the source-image point currently under the viewport center.
            // Ratios survive Firefox reopening the window at a different size.
            viewCenterX: isMediaReady()
                ? (window.innerWidth / 2 - panX) / (getMediaWidth() * zoom)
                : undefined,
            viewCenterY: isMediaReady()
                ? (window.innerHeight / 2 - panY) / (getMediaHeight() * zoom)
                : undefined
        };

        let savedByManager = false;
        if (hasViolentmonkeyStorage) {
            try {
                GM_setValue(PERSIST_KEY, state);
                savedByManager = true;
            } catch (error) {
                console.warn("Auto-Scaler: unable to save to Violentmonkey storage", error);
            }
        }

        // Keep a page-local backup for migration and other userscript managers.
        try {
            localStorage.setItem(PERSIST_KEY, JSON.stringify(state));
        } catch (error) {
            if (!savedByManager) {
                console.warn("Auto-Scaler: unable to save settings", error);
            }
        }

        // Keep image view preferences in their own per-resource record as well.
        // This is intentionally separate from video playback and loop state.
        if (IMAGE_VIEW_PERSIST_KEY) {
            const imageViewState = {
                version: 1,
                savedAt: state.savedAt,
                viewMode: mode,
                constraintsEnabled,
                constraintMode,
                constraintModeAll,
                lastConstraintMode,
                constraintsFree,
                savedConstraintsEnabled,
                savedConstraintModeAll,
                zoom,
                panX,
                panY,
                viewCenterX: state.viewCenterX,
                viewCenterY: state.viewCenterY
            };

            if (hasViolentmonkeyStorage) {
                try {
                    GM_setValue(IMAGE_VIEW_PERSIST_KEY, imageViewState);
                } catch (error) {
                    console.warn("Auto-Scaler: unable to save image view to Violentmonkey storage", error);
                }
            }
            try {
                localStorage.setItem(IMAGE_VIEW_PERSIST_KEY, JSON.stringify(imageViewState));
            } catch (error) {
                // Violentmonkey storage remains the primary persistent copy.
            }
        }

        if (!savedByManager && !hasViolentmonkeyStorage) {
            // localStorage fallback remains persistent unless Firefox clears
            // this website's data when the browser exits.
        }
    }

    function schedulePersistentSave() {
        clearTimeout(persistTimer);
        persistTimer = setTimeout(savePersistentState, 250);
    }

    window.addEventListener("blur", savePersistentState);
    window.addEventListener("pagehide", savePersistentState);
    window.addEventListener("beforeunload", savePersistentState);
    document.addEventListener("visibilitychange", () => {
        if (document.hidden) savePersistentState();
    });

    //-------------------------------------------------------
    // Frame tracking (video): which frame is on screen and how long a frame
    // lasts. Needed for frame stepping with , and .
    // requestVideoFrameCallback reports the exact timestamp of every frame
    // that is shown - also after a seek while paused.
    //-------------------------------------------------------
    let lastFrameTime = null;   // media time (pts) of the frame currently shown
    let prevFrame = null;
    const frameDeltas = [];     // recent single-frame durations

    //-------------------------------------------------------
    // Multiple section loops:
    // X starts a new loop, C saves its end. Select saved loops in the
    // timeline overlay. Shift+Z enables/disables section-loop playback.
    //-------------------------------------------------------
    const sectionLoops = Array.isArray(storedState?.loops)
        ? storedState.loops
            .filter(loop => Number.isInteger(loop.id) &&
                Number.isFinite(loop.start) && Number.isFinite(loop.end) &&
                loop.start >= 0 && loop.end > loop.start)
            .map(loop => ({
                id: loop.id,
                start: loop.start,
                end: loop.end,
                speed: Number.isFinite(loop.speed) && loop.speed > 0 && loop.speed <= 16
                    ? loop.speed
                    : (Number.isFinite(storedState?.playbackRate) && storedState.playbackRate > 0
                        ? storedState.playbackRate
                        : 1),
                zoom: Number.isFinite(loop.zoom) && loop.zoom > 0
                    ? Math.min(20, loop.zoom)
                    : (Number.isFinite(storedState?.zoom) && storedState.zoom > 0
                        ? Math.min(20, storedState.zoom)
                        : 1),
                sequenceSelected: loop.sequenceSelected === true
            }))
        : [];
    let selectedLoopId = sectionLoops.some(loop => loop.id === storedState?.selectedLoopId)
        ? storedState.selectedLoopId
        : (sectionLoops.length ? sectionLoops[0].id : null);
    let pendingLoopStart = Number.isFinite(storedState?.pendingLoopStart)
        ? storedState.pendingLoopStart : null;
    let nextLoopId = sectionLoops.reduce((max, loop) => Math.max(max, loop.id), 0) + 1;
    // Only restore modes explicitly chosen by the user. Fresh installs, resets,
    // and legacy snapshots that merely stored a default mode remain OFF.
    let sectionLoopModeUserSet = storedState?.sectionLoopModeUserSet === true;
    // Explicit mode cycling is independent of the checkbox-derived mode.
    // In particular, LOOP SELECTED must remain available even with several
    // loops checked for a sequence.
    let sectionLoopModeManual = storedState?.sectionLoopModeManual === true;
    let sectionLoopMode = sectionLoopModeUserSet && storedState?.sectionLoopMode === "all" ? "all" :
        (sectionLoopModeUserSet && storedState?.sectionLoopMode === "single" && sectionLoops.length > 0 ? "single" : "off");
    let sectionLoopsEnabled = sectionLoopMode !== "off";
    let lastLoopTime = 0;
    let loopSeekPending = false;

    const LOOP_COLORS = ["#3c6", "#e79b35", "#49a7ff", "#d879d8", "#e55", "#b8c84a", "#48c4b8"];

    function getSelectedLoop() {
        return sectionLoops.find(loop => loop.id === selectedLoopId) || null;
    }

    function getLoopColor(index) {
        return LOOP_COLORS[index % LOOP_COLORS.length];
    }

    // Checked loops form the sequence. With no checked loops, every saved
    // loop participates. Playback order follows the loops' start times.
    function getSequentialLoops() {
        const selected = sectionLoops.filter(loop => loop.sequenceSelected === true);
        const sequence = selected.length > 0 ? selected : sectionLoops;
        return sequence.slice().sort((a, b) => a.start - b.start || a.id - b.id);
    }

    // Keep playback mode derived from the checked loops whenever the
    // selection changes: none = OFF, one = LOOP SELECTED, multiple = LOOP SELECTION.
    function syncLoopModeToSelection(skipSequenceSeek = false) {
        // Checkbox changes take control back from the manual mode cycle.
        sectionLoopModeManual = false;
        const selected = sectionLoops.filter(loop => loop.sequenceSelected === true)
            .sort((a, b) => a.start - b.start || a.id - b.id);

        if (selected.length === 0) {
            sectionLoopMode = "off";
            sectionLoopModeUserSet = false;
            sectionLoopsEnabled = false;
            return;
        }

        sectionLoopMode = selected.length === 1 ? "single" : "all";
        sectionLoopModeUserSet = true;
        sectionLoopsEnabled = true;

        if (selected.length === 1) {
            const onlyLoop = selected[0];
            selectedLoopId = onlyLoop.id;
            lastLoopTime = onlyLoop.start;
            selectLoop(onlyLoop.id, false, false);
        } else if (!skipSequenceSeek) {
            selectFirstSequentialLoop(!media.paused);
        }
    }

    // Clicking loop tabs also builds the selection: the first tab becomes
    // the selected-loop mode; clicking a different tab adds it to the sequence.
    function selectLoopFromTab(id) {
        const loop = sectionLoops.find(item => item.id === id);
        if (!loop) return;

        if (sectionLoopMode === "single" && sectionLoopModeManual) {
            // In explicit LOOP SELECTED mode, changing the active tab changes
            // which clip repeats. It must not silently switch to a sequence.
            selectLoop(id, true);
            savePersistentState();
            return;
        }

        if (sectionLoopMode === "single" && selectedLoopId !== id) {
            const current = getSelectedLoop();
            if (current) current.sequenceSelected = true;
            loop.sequenceSelected = true;
        } else if (sectionLoopMode === "all") {
            // Every newly activated tab joins the existing sequence.
            loop.sequenceSelected = true;
        } else if (sectionLoopMode === "off") {
            loop.sequenceSelected = true;
        }

        syncLoopModeToSelection(true);
        selectLoop(id, true);
        savePersistentState();
    }

    function selectFirstSequentialLoop(resumePlayback) {
        const first = getSequentialLoops()[0];
        if (!first) return;
        selectLoop(first.id, false, false);
        seekToLoopStart(first, resumePlayback);
    }

    function advanceSequentialLoop(resumePlayback = true) {
        const sequence = getSequentialLoops();
        if (sequence.length === 0) return;
        const currentIndex = sequence.findIndex(loop => loop.id === selectedLoopId);
        const next = sequence[(currentIndex + 1 + sequence.length) % sequence.length];
        selectLoop(next.id, false, false);
        seekToLoopStart(next, resumePlayback);
    }

    function selectLoop(id, jumpToStart, showSelectionToast = true) {
        const loop = sectionLoops.find(item => item.id === id);
        if (!loop) return;
        selectedLoopId = id;
        lastLoopTime = loop.start;

        // Each loop owns its playback speed and magnification.
        if (isVideo && Number.isFinite(loop.speed) && loop.speed > 0) {
            media.playbackRate = loop.speed;
        }

        if (Number.isFinite(loop.zoom) && loop.zoom > 0) {
            const oldZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : loop.zoom;
            const newZoom = Math.min(20, loop.zoom);
            const centerX = window.innerWidth / 2;
            const centerY = window.innerHeight / 2;
            panX = centerX + (panX - centerX) * (newZoom / oldZoom);
            panY = centerY + (panY - centerY) * (newZoom / oldZoom);
            zoom = newZoom;
            mode = 2;
            if (constraintsEnabled) constrainPan();
            if (isMediaReady()) scaleMedia();
        }

        if (jumpToStart) media.currentTime = loop.start;
        updateTimeline();
        savePersistentState();
        if (showSelectionToast) {
            showToast("Loop " + (sectionLoops.indexOf(loop) + 1) +
                " | " + loop.speed.toFixed(2) + "x | zoom " + loop.zoom.toFixed(2) + "x");
        }
    }

    // Stop exactly at the loop boundary, seek to the first loop frame, and
    // resume only after the seek is complete. Pausing before seeking prevents
    // the browser from presenting any frames from the section after loop.end.
    function seekToLoopStart(loop, resumePlayback) {
        if (!loop) return;

        // A previous seek can occasionally fail to produce a seeked event
        // (notably when playback reaches the media's actual end). Recover it
        // before starting another restart rather than leaving looping locked.
        if (loopSeekPending) {
            if (media.seeking) return;
            loopSeekPending = false;
        }

        loopSeekPending = true;
        media.pause();
        let finished = false;
        let recoveryTimer = 0;

        const finishSeek = () => {
            if (finished) return;
            finished = true;
            clearTimeout(recoveryTimer);
            media.removeEventListener("seeked", finishSeek);
            loopSeekPending = false;
            lastLoopTime = loop.start;
            frameStepBase = null;
            lastFrameTime = loop.start;
            updatePlayhead();

            if (resumePlayback) {
                media.play().catch(() => {});
            }
        };

        media.addEventListener("seeked", finishSeek);
        try {
            media.currentTime = loop.start;
            // Some browsers do not dispatch seeked when the target is already
            // the current position. Complete immediately if no seek is needed.
            if (!media.seeking && Math.abs(media.currentTime - loop.start) < 0.02) {
                finishSeek();
                return;
            }
            // Last-resort recovery for a seek that never completes or emits
            // seeked. Retry the target once, then release the pending state.
            recoveryTimer = setTimeout(() => {
                if (finished) return;
                if (Math.abs(media.currentTime - loop.start) >= 0.02) {
                    try {
                        media.currentTime = loop.start;
                    } catch (error) {
                        console.warn("Auto-Scaler: loop seek recovery failed", error);
                    }
                }
                recoveryTimer = setTimeout(finishSeek, 500);
            }, 1500);
        } catch (error) {
            media.removeEventListener("seeked", finishSeek);
            clearTimeout(recoveryTimer);
            loopSeekPending = false;
            console.warn("Auto-Scaler: section loop seek failed", error);
            if (resumePlayback) media.play().catch(() => {});
        }
    }

    function enforceLoop(frameTime) {
        const loop = sectionLoopMode !== "off" ? getSelectedLoop() : null;
        if (!loop || media.paused || media.seeking || loopSeekPending) return;

        const t = Number.isFinite(frameTime) ? frameTime : media.currentTime;
        const frameDuration = getFrameDuration();

        // requestVideoFrameCallback reports a frame that has just been
        // presented. As soon as that frame reaches the loop boundary, freeze
        // it and seek before the next out-of-range frame can be displayed.
        const boundary = loop.end - Math.max(0.01, frameDuration * 1.1);
        if (t >= boundary || media.currentTime >= loop.end) {
            if (sectionLoopMode === "all") {
                advanceSequentialLoop(true);
            } else {
                seekToLoopStart(loop, true);
            }
        }
    }

    function formatTime(t) {
        const m = Math.floor(t / 60);
        return m + ":" + (t - m * 60).toFixed(2).padStart(5, "0");
    }

    function setLoopPoint(isStart) {
        const t = media.currentTime;
        if (isStart) {
            pendingLoopStart = t;
            showToast("New loop start: " + formatTime(t) + " (press C/6 to save end)");
        } else if (pendingLoopStart === null && sectionLoops.length > 0) {
            // Pressing C after a completed loop starts the next loop one
            // displayed frame after the latest saved loop's end.
            const previous = sectionLoops.reduce((latest, loop) =>
                !latest || loop.end > latest.end ? loop : latest, null);
            const nextStart = previous.end + getFrameDuration();
            if (isFinite(media.duration) && nextStart >= media.duration) {
                showToast("No room for another loop after the last saved section");
            } else {
                pendingLoopStart = nextStart;
                showToast("Next loop starts 1 frame after the prior end: " + formatTime(nextStart) + " (press C/6 to save end)");
            }
        } else if (pendingLoopStart === null) {
            showToast("Press X/9 to set a new loop start first");
        } else if (t <= pendingLoopStart + 0.05) {
            showToast("Loop end must be after start");
        } else {
            const loop = {
                id: nextLoopId++,
                start: pendingLoopStart,
                end: t,
                speed: media.playbackRate,
                zoom: zoom,
                sequenceSelected: sectionLoops.some(item => item.sequenceSelected === true)
            };
            sectionLoops.push(loop);
            selectedLoopId = loop.id;
            pendingLoopStart = null;
            lastLoopTime = loop.start;
            showToast("Saved loop " + sectionLoops.length + ": " +
                formatTime(loop.start) + " – " + formatTime(loop.end));
        }
        updateTimeline();
        savePersistentState();
    }

    function splitSelectedLoopAtCurrentTime() {
        const loop = getSelectedLoop();
        if (!loop) {
            showToast("Select a loop before splitting (Ctrl+V)");
            return;
        }

        const splitAt = media.currentTime;
        const minimumPartLength = Math.max(0.05, getFrameDuration() * 1.5);
        if (splitAt - loop.start < minimumPartLength ||
            loop.end - splitAt < minimumPartLength) {
            showToast("Move the playhead further inside the selected loop to split it");
            return;
        }

        const index = sectionLoops.findIndex(item => item.id === loop.id);
        const secondPart = {
            id: nextLoopId++,
            start: splitAt,
            end: loop.end,
            speed: loop.speed,
            zoom: loop.zoom,
            sequenceSelected: loop.sequenceSelected === true
        };
        loop.end = splitAt;
        sectionLoops.splice(index + 1, 0, secondPart);

        if (sectionLoopMode === "all" &&
            !getSequentialLoops().some(item => item.id === secondPart.id)) {
            selectFirstSequentialLoop(!media.paused);
        } else {
            selectLoop(secondPart.id, false, false);
        }

        updateTimeline();
        savePersistentState();
        showToast("Loop split into two sections at " + formatTime(splitAt));
    }

    function removeLoop(id) {
        const index = sectionLoops.findIndex(loop => loop.id === id);
        if (index < 0) return;
        const wasSelected = selectedLoopId === id;
        sectionLoops.splice(index, 1);
        if (sectionLoops.length === 0) {
            sectionLoopMode = "off";
            sectionLoopsEnabled = false;
        }
        if (wasSelected) {
            const next = sectionLoops[Math.min(index, sectionLoops.length - 1)];
            selectedLoopId = next ? next.id : null;
            if (next) {
                lastLoopTime = next.start;
                if (isVideo && Number.isFinite(next.speed)) {
                    media.playbackRate = next.speed;
                }
                if (Number.isFinite(next.zoom) && next.zoom > 0) {
                    const oldZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : next.zoom;
                    const newZoom = Math.min(20, next.zoom);
                    const centerX = window.innerWidth / 2;
                    const centerY = window.innerHeight / 2;
                    panX = centerX + (panX - centerX) * (newZoom / oldZoom);
                    panY = centerY + (panY - centerY) * (newZoom / oldZoom);
                    zoom = newZoom;
                    mode = 2;
                    if (constraintsEnabled) constrainPan();
                    if (isMediaReady()) scaleMedia();
                }
            }
        }
        if (sectionLoopMode === "all" &&
            !getSequentialLoops().some(loop => loop.id === selectedLoopId)) {
            selectFirstSequentialLoop(!media.paused);
        }
        updateTimeline();
        savePersistentState();
        showToast("Loop removed");
    }

    function clearLoopPoints() {
        sectionLoops.length = 0;
        selectedLoopId = null;
        pendingLoopStart = null;
        sectionLoopMode = "off";
        sectionLoopsEnabled = false;
        updateTimeline();
        savePersistentState();
        showToast("All section loops cleared");
    }

    function toggleSectionLoops() {
        if (sectionLoops.length === 0) {
            showToast("Create a loop first (X/9 = start, C/6 = end)");
            return;
        }
        // Cycle order: OFF → LOOP SELECTION (checked tabs) → LOOP SELECTED → OFF.
        sectionLoopMode = sectionLoopMode === "off" ? "all" :
            (sectionLoopMode === "all" ? "single" : "off");
        sectionLoopModeUserSet = true;
        sectionLoopModeManual = true;
        sectionLoopsEnabled = sectionLoopMode !== "off";
        if (sectionLoopMode === "all") {
            // Start each selection cycle at its first eligible loop.
            selectFirstSequentialLoop(!media.paused);
        } else if (getSelectedLoop()) {
            lastLoopTime = media.currentTime;
        }
        savePersistentState();
        updateTimeline();
        showToast("Section looping: " + (sectionLoopMode === "off" ? "OFF" :
            sectionLoopMode === "single" ? "LOOP SELECTED" : "LOOP SELECTION"));
    }

    //-------------------------------------------------------
    // Loop timeline: every saved loop has its own colored range and
    // selectable chip. The selected loop's markers can be dragged.
    //-------------------------------------------------------
    let timeline = null;

    const OVERLAY_HIDE_MS = 2000;
    const OVERLAY_SHOW_MS = 1000;
    const MOVE_GAP_MS = 300;
    let overlayOn = storedState?.overlayOn === true;
    let loopOverlayVisible = true;
    let overlaysIdle = false;
    let hideTimer = null;
    let pointerHeld = false;

    function setOverlaysIdle(idle) {
        if (idle === overlaysIdle) return;
        overlaysIdle = idle;
        media.controls = overlayOn && !idle;
        if (timeline?.box) {
            timeline.box.style.transition = "opacity 180ms ease";
            timeline.box.style.opacity = idle || !loopOverlayVisible ? "0" : "1";
            timeline.box.style.pointerEvents = idle || !loopOverlayVisible ? "none" : "auto";
        }
        if (isMediaReady()) scaleMedia();
    }

    function restartHideTimer() {
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => {
            if (pointerHeld) restartHideTimer();
            else setOverlaysIdle(true);
        }, OVERLAY_HIDE_MS);
    }

    function setupAutoHide() {
        let lastX = null;
        let lastY = null;
        let moveStart = 0;
        let lastMove = -Infinity;
        const onInput = (ev) => {
            if (ev.type === "mousemove") {
                if (ev.clientX === lastX && ev.clientY === lastY) return;
                lastX = ev.clientX;
                lastY = ev.clientY;
                const now = performance.now();
                if (now - lastMove > MOVE_GAP_MS) moveStart = now;
                lastMove = now;
                if (overlaysIdle && now - moveStart < OVERLAY_SHOW_MS) return;
            }
            if (ev.type === "pointerdown") pointerHeld = true;
            if (ev.type === "pointerup" || ev.type === "pointercancel" || ev.type === "blur") pointerHeld = false;
            setOverlaysIdle(false);
            restartHideTimer();
        };
        for (const type of ["mousemove", "pointerdown", "pointerup", "pointercancel", "keydown", "keyup", "wheel"]) {
            window.addEventListener(type, onInput, { capture: true, passive: true });
        }
        window.addEventListener("blur", onInput);
        restartHideTimer();
    }


    //-------------------------------------------------------
    // Frame-accurate section export. Source file is selected by
    // the user so exports never depend on screen recording or CORS.
    //-------------------------------------------------------
    let exportBusy = false;

    function loadExternalScript(src, globalName) {
        return new Promise((resolve, reject) => {
            if (window[globalName]) return resolve(window[globalName]);
            const existing = document.querySelector('script[data-autoloop-src="' + src + '"]');
            if (existing) {
                existing.addEventListener("load", () => resolve(window[globalName]), { once: true });
                existing.addEventListener("error", reject, { once: true });
                return;
            }
            const script = document.createElement("script");
            script.src = src;
            script.async = true;
            script.dataset.autoloopSrc = src;
            script.onload = () => window[globalName] ? resolve(window[globalName]) :
                reject(new Error("Export library did not initialize"));
            script.onerror = () => reject(new Error("Could not load export library: " + src));
            document.head.appendChild(script);
        });
    }

    function sanitizeExportBaseName(value) {
        const cleaned = String(value || "")
            .trim()
            .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
            .replace(/[. ]+$/g, "")
            .slice(0, 100);
        return cleaned || "autoloop";
    }

    function getDefaultExportBaseName() {
        let path = "";
        try {
            path = new URL(media.currentSrc || media.src || location.href, location.href).pathname;
            path = decodeURIComponent(path.split("/").pop() || "");
        } catch (_) {}
        const withoutExtension = path.replace(/\.[^.]+$/, "");
        return sanitizeExportBaseName(withoutExtension || "autoloop");
    }

    async function exportSelectedSections(sourceFile, baseName, saveHandle) {
        if (exportBusy) return;
        const loops = getSequentialLoops();
        if (!loops.length) {
            showToast("Create at least one section before exporting");
            return;
        }
        if (!sourceFile) return;
        baseName = sanitizeExportBaseName(baseName);

        exportBusy = true;
        if (timeline?.exportButton) {
            timeline.exportButton.disabled = true;
            timeline.exportButton.textContent = "PREPARING…";
        }

        let ffmpeg;
        try {
            showToast("Loading frame-accurate export engine…");
            const [ffmpegModule, zipModule] = await Promise.all([
                loadExternalScript("https://unpkg.com/@ffmpeg/ffmpeg@0.12.10/dist/umd/ffmpeg.js", "FFmpegWASM"),
                loadExternalScript("https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js", "JSZip")
            ]);
            ffmpeg = new ffmpegModule.FFmpeg();
            ffmpeg.on("log", ({ message }) => {
                if (/error/i.test(message)) console.warn("Auto-Scaler FFmpeg:", message);
            });
            await ffmpeg.load({
                coreURL: "https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd/ffmpeg-core.js",
                wasmURL: "https://unpkg.com/@ffmpeg/core@0.12.6/dist/umd/ffmpeg-core.wasm"
            });

            const inputName = "autoloop-source";
            await ffmpeg.writeFile(inputName, new Uint8Array(await sourceFile.arrayBuffer()));
            const zip = new zipModule();
            const pad = value => String(value).padStart(2, "0");

            for (let i = 0; i < loops.length; i++) {
                const loop = loops[i];
                const outputName = baseName + "-" + pad(i + 1) + ".mp4";
                const duration = Math.max(0, loop.end - loop.start);
                if (duration <= 0) continue;

                showToast("Exporting section " + (i + 1) + " of " + loops.length + "…");
                const result = await ffmpeg.exec([
                    "-i", inputName,
                    "-ss", loop.start.toFixed(6),
                    "-t", duration.toFixed(6),
                    "-map", "0:v:0",
                    "-map", "0:a?",
                    "-c:v", "libx264",
                    "-preset", "slow",
                    "-crf", "14",
                    "-pix_fmt", "yuv420p",
                    "-c:a", "aac",
                    "-b:a", "320k",
                    "-movflags", "+faststart",
                    outputName
                ]);
                if (result !== 0) throw new Error("FFmpeg failed while exporting section " + (i + 1));
                const data = await ffmpeg.readFile(outputName);
                zip.file(outputName, data);
                await ffmpeg.deleteFile(outputName);
            }

            showToast("Packaging exported sections…");
            const archive = await zip.generateAsync({ type: "blob", compression: "STORE" });
            let savedAs = baseName + ".zip";

            if (saveHandle) {
                const writable = await saveHandle.createWritable();
                try {
                    await writable.write(archive);
                    await writable.close();
                } catch (writeError) {
                    try { await writable.abort(); } catch (_) {}
                    throw writeError;
                }
                savedAs = saveHandle.name || savedAs;
            } else {
                // Fallback for browsers without the File System Access save picker.
                const url = URL.createObjectURL(archive);
                const anchor = document.createElement("a");
                anchor.href = url;
                anchor.download = savedAs;
                document.body.appendChild(anchor);
                anchor.click();
                anchor.remove();
                setTimeout(() => URL.revokeObjectURL(url), 60000);
            }
            showToast("Export saved: " + savedAs + " (" + loops.length + " clips)");
        } catch (error) {
            console.error("Auto-Scaler export failed:", error);
            showToast("Export failed: " + (error?.message || "see console"));
        } finally {
            if (ffmpeg) {
                try { await ffmpeg.terminate(); } catch (_) {}
            }
            exportBusy = false;
            if (timeline?.exportButton) {
                timeline.exportButton.disabled = false;
                timeline.exportButton.textContent = "EXPORT";
            }
        }
    }

    function chooseSourceForExport() {
        if (!isVideo) return;
        if (!getSequentialLoops().length) {
            showToast("Create at least one section before exporting");
            return;
        }

        // The native save picker must be opened directly from a user click.
        // Select the destination first, then ask for the source video in a
        // separate click so browser user-activation rules are respected.
        const supportsNativeSave = typeof window.showSaveFilePicker === "function";
        let saveHandle = null;

        const backdrop = document.createElement("div");
        backdrop.style.cssText = "position:fixed; inset:0; z-index:2147483647; display:flex; align-items:center; justify-content:center; padding:16px; box-sizing:border-box; background:rgba(0,0,0,.72);";
        const panel = document.createElement("div");
        panel.style.cssText = "width:min(360px,100%); box-sizing:border-box; padding:16px; border:1px solid #777; border-radius:8px; background:#171717; color:#fff; font:13px/1.4 sans-serif; box-shadow:0 8px 32px rgba(0,0,0,.55);";
        const heading = document.createElement("div");
        heading.textContent = "Export loop clips";
        heading.style.cssText = "font-size:15px; font-weight:bold; margin-bottom:12px;";
        const label = document.createElement("label");
        label.textContent = "Filename base";
        label.style.cssText = "display:block; margin-bottom:5px;";
        const nameInput = document.createElement("input");
        nameInput.type = "text";
        nameInput.value = getDefaultExportBaseName();
        nameInput.maxLength = 100;
        nameInput.spellcheck = false;
        nameInput.style.cssText = "width:100%; box-sizing:border-box; padding:8px; border:1px solid #888; border-radius:4px; background:#292929; color:#fff; font:13px sans-serif;";
        const help = document.createElement("div");
        help.style.cssText = "margin-top:7px; color:#bbb; font-size:11px;";
        const actions = document.createElement("div");
        actions.style.cssText = "display:flex; justify-content:flex-end; gap:8px; margin-top:16px;";
        const makeButton = (text, primary) => {
            const button = document.createElement("button");
            button.type = "button";
            button.textContent = text;
            button.style.cssText = "padding:7px 10px; border:1px solid " + (primary ? "#8ab4f8" : "#888") + "; border-radius:4px; background:" + (primary ? "#24528c" : "#303030") + "; color:#fff; font:12px sans-serif; cursor:pointer;";
            return button;
        };
        const cancel = makeButton("CANCEL", false);
        const continueButton = makeButton(
            supportsNativeSave ? "CHOOSE SAVE LOCATION" : "CHOOSE FILE & EXPORT",
            true
        );

        const updateHelp = () => {
            const base = sanitizeExportBaseName(nameInput.value);
            const clipExample = base + "-01.mp4, " + base + "-02.mp4, etc.";
            if (supportsNativeSave) {
                help.textContent = "Clips: " + clipExample +
                    " Choose a native save location for the ZIP named " + base + ".zip.";
            } else {
                help.textContent = "Clips: " + clipExample +
                    " The ZIP will download as " + base +
                    ".zip. This browser does not support the native save picker.";
            }
        };
        updateHelp();

        nameInput.addEventListener("input", () => {
            // A new base name needs a matching suggested name in the native picker.
            if (saveHandle) {
                saveHandle = null;
                continueButton.textContent = "CHOOSE SAVE LOCATION";
            }
            updateHelp();
        });

        const chooseSourceAndExport = () => {
            const baseName = sanitizeExportBaseName(nameInput.value);
            const chosenHandle = saveHandle;
            backdrop.remove();

            const picker = document.createElement("input");
            picker.type = "file";
            picker.accept = "video/*,.mp4,.mkv,.webm,.mov,.avi,.ogv";
            picker.style.display = "none";
            picker.addEventListener("change", () => {
                const file = picker.files && picker.files[0];
                picker.remove();
                if (file) exportSelectedSections(file, baseName, chosenHandle);
            }, { once: true });
            document.body.appendChild(picker);
            picker.click();
        };

        cancel.addEventListener("click", () => backdrop.remove());
        continueButton.addEventListener("click", async () => {
            if (!supportsNativeSave || saveHandle) {
                chooseSourceAndExport();
                return;
            }

            const baseName = sanitizeExportBaseName(nameInput.value);
            continueButton.disabled = true;
            continueButton.textContent = "OPENING SAVE DIALOG…";
            try {
                saveHandle = await window.showSaveFilePicker({
                    // A fixed picker ID lets the browser remember the user's
                    // export folder. Explicit startIn avoids Linux desktop
                    // portal backends receiving only a bare filename as the
                    // default path, which can leave the Save As name field blank.
                    id: "autoloop-section-export",
                    startIn: "downloads",
                    suggestedName: baseName + ".zip",
                    types: [{
                        description: "ZIP archive",
                        accept: { "application/zip": [".zip"] }
                    }],
                    excludeAcceptAllOption: true
                });
                continueButton.textContent = "CHOOSE SOURCE & EXPORT";
                updateHelp();
                help.textContent += " Selected destination: " + saveHandle.name + ".";
            } catch (error) {
                if (error?.name === "AbortError") {
                    showToast("Save location selection cancelled");
                } else {
                    console.error("Auto-Scaler could not open the native save dialog:", error);
                    showToast("Could not open native save dialog: " + (error?.message || "see console"));
                }
                continueButton.textContent = "CHOOSE SAVE LOCATION";
            } finally {
                continueButton.disabled = false;
            }
        });

        actions.append(cancel, continueButton);
        panel.append(heading, label, nameInput, help, actions);
        backdrop.appendChild(panel);
        backdrop.addEventListener("click", ev => {
            if (ev.target === backdrop) backdrop.remove();
        });
        document.body.appendChild(backdrop);
        nameInput.focus();
        nameInput.select();
    }
    function createTimeline() {
        const make = (parent, css) => {
            const el = document.createElement("div");
            el.style.cssText = "position:absolute;" + css;
            parent.appendChild(el);
            return el;
        };
        const box = make(document.body,
            "height:64px; z-index:2147483646; background:rgba(0,0,0,0); border-radius:5px; user-select:none; box-sizing:border-box; opacity:1; transition:opacity 180ms ease;");
        box.style.position = "fixed";
        const loopList = make(box,
            "left:8px; right:8px; top:22px; height:18px; display:block; overflow:hidden; white-space:nowrap;");
        const status = make(box,
            "left:140px; right:58px; top:4px; height:14px; color:#fff; font:10px/14px sans-serif; text-align:center; pointer-events:none;");

        const selectionActions = make(box,
            "left:8px; top:22px; height:18px; display:flex; align-items:center; gap:4px;");
        const makeSelectionButton = (text, title, onClick) => {
            const button = document.createElement("button");
            button.type = "button";
            button.textContent = text;
            button.title = title;
            button.style.cssText = "height:16px; box-sizing:border-box; padding:0 4px; border:1px solid #aaa; border-radius:3px; background:rgba(20,20,20,.85); color:#fff; font:8px/14px sans-serif; cursor:pointer; white-space:nowrap;";
            button.addEventListener("click", ev => {
                ev.preventDefault();
                ev.stopPropagation();
                onClick();
            });
            selectionActions.appendChild(button);
            return button;
        };
        const selectAllButton = makeSelectionButton(
            "SELECT ALL",
            "Check every loop tab for sequence playback",
            () => setAllLoopSelection(true)
        );
        const deselectAllButton = makeSelectionButton(
            "DESELECT ALL",
            "Clear every loop tab checkbox. With none checked, all loops play.",
            () => setAllLoopSelection(false)
        );

        // Compact mode indicators sit between the bulk-selection buttons and tabs.
        // The active symbol is highlighted and each symbol has a descriptive tooltip.
        const modeIcons = {};
        const modeIconGroup = document.createElement("div");
        modeIconGroup.style.cssText = "display:flex; align-items:center; gap:5px; height:16px; margin:0 2px;";
        [
            ["off", "■", "Sections OFF"],
            ["all", "↻", "LOOP SELECTION: checked clips in sequence"],
            ["single", "↺", "LOOP SELECTED: repeat active clip"]
        ].forEach(([mode, glyph, title]) => {
            const icon = document.createElement("button");
            icon.type = "button";
            icon.textContent = glyph;
            icon.title = title + " (click to select)";
            icon.setAttribute("aria-label", title);
            icon.style.cssText = "display:inline-flex; align-items:center; justify-content:center; min-width:16px; height:16px; padding:0; border:0; border-radius:3px; background:transparent; color:#777; font: bold 13px/14px sans-serif; opacity:.55; cursor:pointer;";
            icon.addEventListener("click", ev => {
                ev.preventDefault();
                ev.stopPropagation();
                if (sectionLoops.length === 0 && mode !== "off") {
                    showToast("Create a loop first (X/9 = start, C/6 = end)");
                    return;
                }
                sectionLoopMode = mode;
                sectionLoopsEnabled = mode !== "off";
                sectionLoopModeUserSet = mode !== "off";
                sectionLoopModeManual = mode !== "off";
                if (mode === "single" && !getSelectedLoop() && sectionLoops.length) {
                    selectedLoopId = sectionLoops[0].id;
                }
                if (mode === "all" && !sectionLoops.some(loop => loop.sequenceSelected)) {
                    // With no explicit checkbox selection, all saved loops form the sequence.
                    sectionLoops.forEach(loop => { loop.sequenceSelected = false; });
                }
                if (mode === "single") {
                    const active = getSelectedLoop();
                    if (active) lastLoopTime = active.start;
                } else if (mode === "all") {
                    selectFirstSequentialLoop(!media.paused);
                }
                updateTimeline();
                savePersistentState();
                showToast("Section looping: " + (mode === "off" ? "OFF" :
                    mode === "single" ? "LOOP SELECTED" : "LOOP SELECTION"));
            });
            modeIconGroup.appendChild(icon);
            modeIcons[mode] = icon;
        });
        selectionActions.appendChild(modeIconGroup);

        // Put the bulk-selection controls and mode indicators immediately to the left
        // of the tabs. Measure the rendered group so the tabs never overlap it.
        const selectionActionsWidth = selectionActions.getBoundingClientRect().width;
        loopList.style.left = Math.ceil(selectionActionsWidth + 16) + "px";

        const exportButton = document.createElement("button");
        exportButton.type = "button";
        exportButton.textContent = "EXPORT";
        exportButton.title = "Export selected sequence sections as frame-accurate MP4 clips";
        exportButton.style.cssText = "position:absolute; right:8px; top:0; z-index:10; padding:2px 6px; border:1px solid #aaa; border-radius:3px; background:rgba(20,20,20,.85); color:#fff; font:9px/14px sans-serif; cursor:pointer;";
        exportButton.addEventListener("click", ev => {
            ev.preventDefault();
            ev.stopPropagation();
            chooseSourceForExport();
        });
        box.appendChild(exportButton);
        const track = make(box, "left:10px; right:10px; top:42px; bottom:0; cursor:pointer; touch-action:none;");
        make(track, "left:0; right:0; top:10px; height:4px; background:rgba(220,220,220,0.65); border-radius:3px;");
        const segments = make(track, "left:0; right:0; top:0; bottom:0; pointer-events:none;");
        const head = make(track,
            "top:2px; width:4px; margin-left:-2px; height:10px; border-radius:3px; " +
            "background:#fff; box-shadow:0 0 0 1px #00e5ff, 0 0 7px 3px rgba(0,229,255,.9); " +
            "z-index:110; cursor:default; touch-action:none; pointer-events:none; display:none;");
        const handle = color => make(track,
            "top:1px; width:10px; margin-left:-5px; height:22px; border-radius:3px; cursor:ew-resize; touch-action:none; z-index:5; background:" + color + ";");
        timeline = { box, loopList, status, selectAllButton, deselectAllButton, modeIcons, exportButton, track, segments, head, start: handle("#3c6"), end: handle("#e55") };

        // Ctrl+wheel over the loop tabs selects the previous/next tab instead
        // of zooming the video. The normal Ctrl+wheel zoom remains active elsewhere.
        let lastLoopTabWheelAt = 0;
        loopList.addEventListener("wheel", ev => {
            if (!ev.ctrlKey || ev.shiftKey || ev.altKey || ev.metaKey) return;
            const delta = ev.deltaY !== 0 ? ev.deltaY : ev.deltaX;
            if (!delta || sectionLoops.length === 0) return;

            ev.preventDefault();
            ev.stopPropagation();

            const now = performance.now();
            if (now - lastLoopTabWheelAt < 120) return;
            lastLoopTabWheelAt = now;

            const currentIndex = sectionLoops.findIndex(loop => loop.id === selectedLoopId);
            const direction = delta > 0 ? 1 : -1;
            const nextIndex = currentIndex < 0
                ? (direction > 0 ? 0 : sectionLoops.length - 1)
                : (currentIndex + direction + sectionLoops.length) % sectionLoops.length;
            selectLoop(sectionLoops[nextIndex].id, true);
        }, { passive: false });

        box.addEventListener("contextmenu", ev => ev.preventDefault());
        makeDraggable(timeline.start, track, true);
        makeDraggable(timeline.end, track, false);

        // Clicking anywhere on the track seeks. Dragging scrubs continuously,
        // pauses while moving, and resumes if playback was active beforehand.
        let seekDrag = null;

        const seekAtPointer = ev => {
            if (!isFinite(media.duration) || media.duration <= 0) return;

            const rect = track.getBoundingClientRect();
            const ratio = Math.max(
                0,
                Math.min(
                    1,
                    (ev.clientX - rect.left) / Math.max(1, rect.width)
                )
            );

            let time = ratio * media.duration;

            // Hold Ctrl while clicking or scrubbing to magnetically snap the
            // playhead to the nearest start or end edge of any saved loop.
            if (ev.ctrlKey && sectionLoops.length > 0) {
                let nearestEdge = null;
                let nearestDistance = Infinity;
                for (const loop of sectionLoops) {
                    for (const edge of [loop.start, loop.end]) {
                        const distance = Math.abs(edge - time);
                        if (distance < nearestDistance) {
                            nearestDistance = distance;
                            nearestEdge = edge;
                        }
                    }
                }
                if (nearestEdge !== null) time = nearestEdge;
            }

            media.currentTime = time;
            lastFrameTime = time;
            frameStepBase = null;
            updatePlayhead();
        };

        track.addEventListener("pointerdown", ev => {
            if (
                ev.button !== 0 ||
                !isFinite(media.duration) ||
                media.duration <= 0 ||
                seekDrag
            ) {
                return;
            }

            ev.preventDefault();
            ev.stopPropagation();

            seekDrag = {
                pointerId: ev.pointerId,
                wasPlaying: !media.paused
            };

            media.pause();
            seekAtPointer(ev);
            track.setPointerCapture(ev.pointerId);
        });

        track.addEventListener("pointermove", ev => {
            if (!seekDrag || ev.pointerId !== seekDrag.pointerId) return;
            ev.preventDefault();
            seekAtPointer(ev);
        });

        const endSeekDrag = ev => {
            if (!seekDrag || ev.pointerId !== seekDrag.pointerId) return;

            const wasPlaying = seekDrag.wasPlaying;
            seekDrag = null;

            if (track.hasPointerCapture(ev.pointerId)) {
                track.releasePointerCapture(ev.pointerId);
            }

            if (wasPlaying) media.play().catch(() => {});
        };

        track.addEventListener("pointerup", endSeekDrag);
        track.addEventListener("pointercancel", endSeekDrag);

        track.addEventListener("lostpointercapture", ev => {
            if (!seekDrag || ev.pointerId !== seekDrag.pointerId) return;

            const wasPlaying = seekDrag.wasPlaying;
            seekDrag = null;

            if (wasPlaying) media.play().catch(() => {});
        });
    }

    function makeDraggable(el, track, isStart) {
        let drag = null;
        const preview = () => {
            if (drag && !media.seeking && media.currentTime !== drag.time) media.currentTime = drag.time;
        };
        media.addEventListener("seeked", preview);

        el.addEventListener("pointerdown", ev => {
            const loop = getSelectedLoop();
            if (ev.button !== 0 || !isFinite(media.duration) || !loop) return;
            ev.preventDefault();
            ev.stopPropagation();
            drag = {
                x: ev.clientX,
                time: isStart ? loop.start : loop.end,
                loopId: loop.id,
                wasPlaying: !media.paused,
                moved: false
            };
            media.pause();
            el.setPointerCapture(ev.pointerId);
        });

        el.addEventListener("pointermove", ev => {
            if (!drag) return;
            const loop = sectionLoops.find(item => item.id === drag.loopId);
            if (!loop) return;
            const dx = ev.clientX - drag.x;
            if (dx === 0) return;
            drag.x = ev.clientX;
            drag.moved = true;
            let perPixel = media.duration / Math.max(1, track.clientWidth);
            if (ev.shiftKey) perPixel = Math.min(perPixel / 10, getFrameDuration());
            const min = isStart ? 0 : loop.start + 0.05;
            const max = isStart ? loop.end - 0.05 : media.duration;
            drag.time = Math.max(min, Math.min(max, drag.time + dx * perPixel));
            if (isStart) loop.start = drag.time;
            else loop.end = drag.time;
            updateTimeline();
            schedulePersistentSave();
            showToast("Loop " + (isStart ? "start: " : "end: ") + formatTime(drag.time));
            preview();
        });

        el.addEventListener("lostpointercapture", () => {
            if (!drag) return;
            const { time, wasPlaying, moved } = drag;
            drag = null;
            if (moved) media.currentTime = time;
            if (wasPlaying) media.play().catch(() => {});
            savePersistentState();
        });
    }

    function setAllLoopSelection(selected) {
        for (const loop of sectionLoops) {
            loop.sequenceSelected = selected;
        }

        syncLoopModeToSelection();

        if (sectionLoopMode === "all" && sectionLoops.length > 0) {
            // Keep playback aligned with the newly applied sequence selection.
            // With none checked, getSequentialLoops() intentionally includes all loops.
            selectFirstSequentialLoop(!media.paused);
        }

        savePersistentState();
        updateTimeline();
        showToast(selected
            ? "All loops selected for the playback sequence"
            : "No loops checked; playback sequence includes all loops");
    }

    function updatePlayhead() {
        if (!timeline || !isFinite(media.duration)) return;
        const selected = getSelectedLoop();
        const isOnSelectedLoop = !!selected &&
            media.currentTime >= selected.start &&
            media.currentTime <= selected.end;
        const isHighlighted = !media.paused && isOnSelectedLoop;
        const trackHeight = parseFloat(timeline.track.style.height) || 22;

        // The playhead remains a full-height marker at all times. Only its
        // glow changes when playback is inside the currently selected loop.
        timeline.head.style.top = "0px";
        timeline.head.style.height = trackHeight + "px";
        timeline.head.style.left = (media.currentTime / media.duration * 100) + "%";
        timeline.head.style.background = "linear-gradient(to right, transparent 0px, #fff 1px, #fff 3px, transparent 4px)";
        timeline.head.style.boxShadow = isHighlighted
            ? "0 0 0 1px #00e5ff, 0 0 7px 3px rgba(0,229,255,.9)"
            : "0 0 3px 1px rgba(0,0,0,.9)";
        timeline.head.style.display = "block";
    }

    function updateTimeline() {
        if (!isVideo || !isFinite(media.duration) || media.duration <= 0) return;
        const selected = getSelectedLoop();
        // Keep the timeline visible by default, even with no loops saved.
        const visible = true;
        if (!timeline) {
            createTimeline();
        }
        timeline.box.style.display = loopOverlayVisible ? "block" : "none";

        const r = media.getBoundingClientRect();
        const left = Math.max(0, r.left) + 8;
        const right = Math.min(window.innerWidth, r.right) - 8;
        const bottom = Math.min(window.innerHeight, r.bottom) -
            (media.controls ? CONTROLS_ZONE_PX : 0) - 8;
        timeline.box.style.left = left + "px";
        timeline.box.style.width = Math.max(60, right - left) + "px";
        timeline.box.style.top = Math.max(0, bottom - 64) + "px";
        timeline.status.style.display = timeline.box.clientWidth < 280 ? "none" : "block";
        timeline.selectAllButton.disabled = sectionLoops.length === 0;
        timeline.deselectAllButton.disabled = sectionLoops.length === 0;
        for (const button of [timeline.selectAllButton, timeline.deselectAllButton]) {
            button.style.opacity = button.disabled ? "0.45" : "1";
            button.style.cursor = button.disabled ? "default" : "pointer";
        }

        timeline.status.textContent = pendingLoopStart !== null
            ? "SET END (C)"
            : (sectionLoopMode === "single" ? "LOOP SELECTED" :
                sectionLoopMode === "all" ? "LOOP SELECTION " + getSequentialLoops().length + "/" + sectionLoops.length : "SECTIONS OFF");
        timeline.status.style.color = pendingLoopStart !== null
            ? "#fc3" : (sectionLoopMode !== "off" ? "#7fda91" : "#ccc");

        for (const [mode, icon] of Object.entries(timeline.modeIcons)) {
            const active = sectionLoopMode === mode;
            icon.style.color = active ? (mode === "off" ? "#ddd" : "#7fda91") : "#777";
            icon.style.opacity = active ? "1" : ".4";
            icon.style.textShadow = active ? "0 0 4px currentColor" : "none";
            icon.setAttribute("aria-label", icon.title + (active ? " (active)" : ""));
        }

        timeline.loopList.replaceChildren();
        // Present tabs in timeline order, independent of the order in which
        // their loops were originally created.
        const orderedLoops = sectionLoops.slice().sort((a, b) =>
            a.start - b.start || a.end - b.end || a.id - b.id
        );
        // Give overlapping loops separate rows, reusing a row when the
        // previous loop in that row has ended.
        const laneEnds = [];
        const loopLanes = orderedLoops.map(loop => {
            let lane = laneEnds.findIndex(end => end <= loop.start);
            if (lane < 0) lane = laneEnds.length;
            laneEnds[lane] = loop.end;
            return { loop, lane };
        });
        const laneCount = Math.max(1, laneEnds.length);
        const laneCounts = Array(laneCount).fill(0);
        loopLanes.forEach(item => laneCounts[item.lane]++);
        const maxTabsPerLane = Math.max(1, ...laneCounts);
        const tabGap = 3;
        const widthPerTab = Math.min(104, Math.max(0,
            (timeline.loopList.clientWidth - Math.max(0, maxTabsPerLane - 1) * tabGap) /
            maxTabsPerLane));
        const chipFontSize = Math.max(6, Math.min(10, 5 + widthPerTab / 21));
        const checkboxSize = 10;
        const tabRowHeight = 20;
        const tabsHeight = Math.max(18, laneCount * tabRowHeight - 2);
        const trackTop = 22 + tabsHeight + 2;
        const trackHeight = Math.max(22, laneCount * 14 + 4);
        const boxHeight = trackTop + trackHeight + 2;
        timeline.loopList.style.height = tabsHeight + "px";
        timeline.box.style.height = boxHeight + "px";
        timeline.box.style.top = Math.max(0, bottom - boxHeight) + "px";
        timeline.track.style.top = trackTop + "px";
        timeline.track.style.height = trackHeight + "px";
        timeline.track.style.bottom = "auto";
        const tabRows = Array.from({ length: laneCount }, (_, lane) => {
            const row = document.createElement("div");
            row.style.cssText = "position:absolute; left:0; right:0; top:" +
                (lane * tabRowHeight) + "px; height:17px; display:flex; align-items:stretch; gap:3px; overflow:hidden; white-space:nowrap;";
            timeline.loopList.appendChild(row);
            return row;
        });
        loopLanes.forEach(({ loop, lane }, index) => {
            const chip = document.createElement("div");
            const isSelected = loop.id === selectedLoopId;
            chip.style.cssText =
                "display:flex; flex:0 1 104px; width:104px; max-width:104px; min-width:0; align-items:center; gap:" +
                Math.max(1, chipFontSize * 0.2) + "px; height:17px; box-sizing:border-box; " +
                "padding:0 " + Math.max(1, chipFontSize * 0.3) + "px; border-radius:3px; border:1px solid " +
                (isSelected ? "#fff" : "#777") + "; background:" +
                getLoopColor(index) + "; color:#111; font:" + chipFontSize + "px/" +
                Math.max(9, chipFontSize + 4) + "px sans-serif; cursor:pointer; overflow:hidden;";
            chip.title = "Select loop " + (index + 1) + " and jump to its start";
            chip.addEventListener("click", ev => {
                ev.preventDefault();
                ev.stopPropagation();
                if (ev.ctrlKey) {
                    // Ctrl+click anywhere on the tab toggles sequence inclusion.
                    include.click();
                    return;
                }
                selectLoopFromTab(loop.id);
            });

            const include = document.createElement("input");
            include.type = "checkbox";
            include.checked = loop.sequenceSelected === true;
            include.title = "Include in the sequence. If no loops are checked, all loops play.";
            include.setAttribute("aria-label", "Include loop " + (index + 1) + " in the playback sequence");
            include.style.cssText =
                "flex:0 0 auto; width:" + checkboxSize + "px; height:" + checkboxSize +
                "px; margin:0; padding:0; cursor:pointer; border-radius:2px; " +
                "accent-color:" + (include.checked ? "#00e5ff" : "#f4f4f4") + "; " +
                "outline:" + (include.checked ? "1px solid #fff" : "1px solid #222") + "; " +
                "outline-offset:0;";

            // The entire left half of the tab is the checkbox hit area.
            // Clicking there toggles sequence inclusion; Ctrl+click anywhere
            // on the tab performs the same action.
            const includeHitArea = document.createElement("span");
            includeHitArea.title = "Toggle this loop in the sequence (or Ctrl+click anywhere on the tab)";
            includeHitArea.style.cssText =
                "flex:0 0 50%; width:50%; max-width:50%; min-width:0; height:100%; " +
                "display:flex; align-items:center; justify-content:center; cursor:pointer;";
            includeHitArea.addEventListener("click", ev => {
                if (ev.target === include) return;
                ev.preventDefault();
                ev.stopPropagation();
                include.click();
            });
            include.addEventListener("click", ev => ev.stopPropagation());
            includeHitArea.appendChild(include);
            include.addEventListener("change", ev => {
                ev.stopPropagation();
                loop.sequenceSelected = include.checked;
                syncLoopModeToSelection();
                const hasCheckedLoops = sectionLoops.some(item => item.sequenceSelected === true);
                if (sectionLoopMode === "all") {
                    showToast("Loop sequence: " + getSequentialLoops().length + " selected loop(s)");
                } else if (sectionLoopMode === "single") {
                    showToast("Loop selected: " + getSelectedLoop().id);
                } else if (!hasCheckedLoops) {
                    showToast("Loop mode: OFF");
                }
                savePersistentState();
                updateTimeline();
            });
            chip.appendChild(includeHitArea);

            const label = document.createElement("span");
            label.style.cssText = "min-width:0; flex:1 1 auto; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;";
            label.textContent =
                (index + 1) + ": " +
                formatTime(loop.start) + "–" + formatTime(loop.end) +
                " | " + loop.speed.toFixed(2) + "x | Z " + loop.zoom.toFixed(2);
            chip.appendChild(label);

            const remove = document.createElement("span");
            remove.textContent = "×";
            remove.title = "Remove this loop";
            remove.style.cssText = "flex:0 0 auto; font-size:" + chipFontSize + "px; font-weight:bold; padding:0 2px; cursor:pointer; color:#300;";
            remove.addEventListener("click", ev => {
                ev.preventDefault();
                ev.stopPropagation();
                removeLoop(loop.id);
            });
            chip.appendChild(remove);
            tabRows[lane].appendChild(chip);
        });

        timeline.segments.replaceChildren();
        // Render each loop in its own padded lane, with a clear gap
        // between stacked clips and a little breathing room at the edges.
        const laneStride = (trackHeight - 4) / laneCount;
        loopLanes.forEach(({ loop, lane }, index) => {
            // The whole loop interval is a transparent hit target, making
            // Shift+click easy even though the visible colored bar is narrow.
            // A normal click still bubbles to the timeline and scrubs the playhead.
            const segment = document.createElement("div");
            const isSelected = loop.id === selectedLoopId;
            const start = loop.start / media.duration * 100;
            const width = (loop.end - loop.start) / media.duration * 100;

            segment.style.cssText =
                "position:absolute; top:0; height:" + trackHeight + "px; " +
                "left:" + start + "%; width:" + width +
                "%; min-width:6px; box-sizing:border-box; " +
                "background:transparent; pointer-events:auto; cursor:pointer; z-index:" +
                (isSelected ? "100" : String(lane + 1)) + ";";

            const visibleBar = document.createElement("div");
            const barHeight = Math.min(10, Math.max(3, laneStride - 4));
            const barTop = 2 + lane * laneStride + (laneStride - barHeight) / 2;
            visibleBar.style.cssText =
                "position:absolute; left:0; right:0; " +
                "top:" + barTop + "px; height:" + barHeight +
                "px; border-radius:3px; background:" +
                getLoopColor(index) + "; opacity:" +
                (isSelected ? "1" : "0.75") +
                "; pointer-events:none;";

            segment.appendChild(visibleBar);
            segment.title = "Shift+click to switch to loop " + (index + 1) +
                ": " + formatTime(loop.start) + "–" + formatTime(loop.end);

            segment.addEventListener("pointerdown", ev => {
                if (ev.button !== 0 || !ev.shiftKey) return;

                // Stop the parent timeline handler so this gesture switches
                // chapters instead of starting a playhead seek.
                ev.preventDefault();
                ev.stopPropagation();
                selectLoop(loop.id, true);
            });

            timeline.segments.appendChild(segment);
        });

        timeline.start.style.display = selected ? "block" : "none";
        timeline.end.style.display = selected ? "block" : "none";
        if (selected) {
            timeline.start.style.top = "0px";
            timeline.end.style.top = "0px";
            timeline.start.style.height = trackHeight + "px";
            timeline.end.style.height = trackHeight + "px";
            timeline.start.style.left = (selected.start / media.duration * 100) + "%";
            timeline.end.style.left = (selected.end / media.duration * 100) + "%";
        }

        updatePlayhead();

        if (pendingLoopStart !== null) {
            if (!timeline.pending) {
                timeline.pending = document.createElement("div");
                timeline.pending.style.cssText =
                    "position:absolute; top:1px; width:2px; margin-left:-1px; height:22px; background:#fc3; z-index:4; pointer-events:none;";
                timeline.track.appendChild(timeline.pending);
            }
            timeline.pending.style.display = "block";
            timeline.pending.style.left = (pendingLoopStart / media.duration * 100) + "%";
        } else if (timeline.pending) {
            timeline.pending.style.display = "none";
        }
        updatePlayhead();
    }

    function trackFrames() {
        if (typeof media.requestVideoFrameCallback !== "function") {
            // Fallback: poll at display refresh rate rather than relying only
            // on the much less frequent timeupdate event.
            const pollLoopBoundary = () => {
                if (!media.paused) enforceLoop(media.currentTime);
                requestAnimationFrame(pollLoopBoundary);
            };
            requestAnimationFrame(pollLoopBoundary);
            return;
        }

        const onFrame = (now, meta) => {
            lastFrameTime = meta.mediaTime;
            if (prevFrame && meta.presentedFrames - prevFrame.presented === 1) {
                const d = meta.mediaTime - prevFrame.mediaTime;
                if (d > 0.001 && d < 0.2) {
                    frameDeltas.push(d);
                    if (frameDeltas.length > 15) frameDeltas.shift();
                }
            }
            prevFrame = { presented: meta.presentedFrames, mediaTime: meta.mediaTime };
            enforceLoop(meta.mediaTime);
            updatePlayhead();
            media.requestVideoFrameCallback(onFrame);
        };
        media.requestVideoFrameCallback(onFrame);
    }

    // Median of the measured frame durations; 1/30 s until something was measured
    function getFrameDuration() {
        if (frameDeltas.length === 0) return 1 / 30;
        const sorted = [...frameDeltas].sort((a, b) => a - b);
        return sorted[Math.floor(sorted.length / 2)];
    }

    // Video defaults: overlay (controls) off, loop on, low volume, no autoplay
    // but a short preview playback when the tab is opened.
    if (isVideo) {
        media.controls = overlayOn;
        media.setAttribute('controlsList', 'nodownload');
        media.loop = typeof storedState?.nativeLoop === "boolean" ? storedState.nativeLoop : true;

        const savedRate = Number(storedState?.playbackRate);
        if (Number.isFinite(savedRate) && savedRate > 0 && savedRate <= 16) {
            media.playbackRate = savedRate;
        }

        const restoredLoop = getSelectedLoop();
        if (restoredLoop && Number.isFinite(restoredLoop.speed) &&
            restoredLoop.speed > 0 && restoredLoop.speed <= 16) {
            media.playbackRate = restoredLoop.speed;
        }

        // Drop the autoplay attribute and pause (pause() also cancels an
        // autoplay that is still pending); the preview below plays explicitly.
        media.autoplay = false;
        media.removeAttribute("autoplay");
        media.pause();

        // Restore the last position after media metadata is available.
        const savedCurrentTime = Number(storedState?.currentTime);
        if (Number.isFinite(savedCurrentTime) && savedCurrentTime >= 0) {
            const restorePlayhead = () => {
                if (!Number.isFinite(media.duration)) return;
                const restoreTime = Math.min(savedCurrentTime, Math.max(0, media.duration - 0.001));
                try {
                    media.currentTime = restoreTime;
                } catch (error) {
                    console.warn("Auto-Scaler: unable to restore playhead", error);
                }
            };
            if (media.readyState >= 1 && Number.isFinite(media.duration)) {
                restorePlayhead();
            } else {
                media.addEventListener("loadedmetadata", restorePlayhead, { once: true });
            }
        }

        trackFrames();
        setupAutoHide();
        // Fallback for background tabs and browsers without frame callbacks
        if (typeof media.requestVideoFrameCallback !== "function") {
            media.addEventListener("timeupdate", () => enforceLoop(media.currentTime));
        }
        media.addEventListener("timeupdate", () => {
            updatePlayhead();
            const now = Date.now();
            if (now - lastPlayheadSaveAt >= 1000) {
                lastPlayheadSaveAt = now;
                savePersistentState();
            }
        });
        media.addEventListener("pause", savePersistentState);
        media.addEventListener("seeked", savePersistentState);
        media.addEventListener("volumechange", savePersistentState);
        window.addEventListener("resize", () => requestAnimationFrame(updateTimeline));
        // If a section loop reaches the actual end of the video, restart at
        // the selected loop's start. Native whole-video looping (L) is separate.
        media.addEventListener("ended", () => {
            const loop = sectionLoopMode !== "off" ? getSelectedLoop() : null;
            if (!loop || loopSeekPending) return;
            if (sectionLoopMode === "all") advanceSequentialLoop(true);
            else seekToLoopStart(loop, true);
        });

        let userInteracted = false;
        const markInteracted = () => { userInteracted = true; };
        window.addEventListener("keydown", markInteracted, { capture: true, once: true });
        window.addEventListener("mousedown", markInteracted, { capture: true, once: true });

        // Start at a low volume. Set again once the metadata is loaded, in case
        // the browser resets it while loading - unless the user already changed it.
        const savedVolume = Number(storedState?.volume);
        media.volume = Number.isFinite(savedVolume) ? Math.max(0, Math.min(1, savedVolume)) : VOLUME_START;
        if (typeof storedState?.muted === "boolean") media.muted = storedState.muted;
        media.addEventListener("loadedmetadata", () => {
            // Browsers may reset volume while metadata loads. Reapply the
            // saved setting unless the user has already changed it this session.
            if (userInteracted) return;
            if (Number.isFinite(savedVolume)) {
                media.volume = Math.max(0, Math.min(1, savedVolume));
                if (typeof storedState?.muted === "boolean") media.muted = storedState.muted;
            } else {
                media.volume = VOLUME_START;
            }
            savePersistentState();
        }, { once: true });

        // Preview: play for PREVIEW_MS once playback has really started, then pause.
        // If the browser refuses to play with sound, retry muted and unmute afterwards.
        let mutedByPreview = false;
        media.addEventListener("playing", () => {
            setTimeout(() => {
                if (!userInteracted) media.pause();
                if (mutedByPreview) {
                    media.muted = false;
                    mutedByPreview = false;
                }
            }, PREVIEW_MS);
        }, { once: true });
        media.play().catch(() => {
            if (userInteracted || media.muted) return;
            mutedByPreview = true;
            media.muted = true;
            media.play().catch(() => {
                media.muted = false;
                mutedByPreview = false;
            });
        });
    }

    //-------------------------------------------------------
    // Global styles for full-window display
    //-------------------------------------------------------
    document.documentElement.style.cssText = "margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#000;";
    document.body.style.cssText = "margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#000;";

    //-------------------------------------------------------
    // Media base style (CRITICAL - from working script)
    //-------------------------------------------------------
    // All inline styles are set with !important and can be re-applied at any
    // time, because the browser (or its media UI) may touch the element's
    // styles when e.g. the controls are toggled.
    function forceStyle(prop, value) {
        media.style.setProperty(prop, value, "important");
    }

    function applyBaseStyle() {
        forceStyle("position", "absolute");
        forceStyle("left", "0");
        forceStyle("top", "0");
        forceStyle("transform-origin", "0 0");
        forceStyle("margin", "0");
        forceStyle("padding", "0");
        forceStyle("max-width", "none");
        forceStyle("max-height", "none");
        forceStyle("min-width", "0");
        forceStyle("min-height", "0");
        forceStyle("display", "block");
        forceStyle("cursor", "grab");
    }

    applyBaseStyle();

    //-------------------------------------------------------
    // Mode switching
    //-------------------------------------------------------
    // Restore the saved view, pan and constraint configuration for this media URL.
    // The currently selected loop's zoom takes precedence over the global zoom.
    const selectedLoopForRestore = getSelectedLoop();
    const savedZoom = Number.isFinite(selectedLoopForRestore?.zoom) && selectedLoopForRestore.zoom > 0
        ? selectedLoopForRestore.zoom
        : storedState?.zoom;

    const hasSavedZoom = Number.isFinite(savedZoom) && savedZoom > 0;

    const storedViewMode = storedState?.viewMode;
    let mode = Number.isInteger(storedViewMode) && [0, 1, 2, 3].includes(storedViewMode)
        ? storedViewMode
        : (hasSavedZoom ? 2 : 0);
    let constraintsEnabled = typeof storedState?.constraintsEnabled === "boolean"
        ? storedState.constraintsEnabled : true;
    let constraintMode = storedState?.constraintMode === 0 || storedState?.constraintMode === 1
        ? storedState.constraintMode
        : (window.innerHeight > window.innerWidth ? 0 : 1);
    let constraintModeAll = typeof storedState?.constraintModeAll === "boolean"
        ? storedState.constraintModeAll : false;
    let lastConstraintMode = storedState?.lastConstraintMode === 0 || storedState?.lastConstraintMode === 1
        ? storedState.lastConstraintMode : constraintMode;
    let constraintsFree = storedState?.constraintsFree === true;
    let savedConstraintsEnabled = typeof storedState?.savedConstraintsEnabled === "boolean"
        ? storedState.savedConstraintsEnabled : true;
    let savedConstraintModeAll = typeof storedState?.savedConstraintModeAll === "boolean"
        ? storedState.savedConstraintModeAll : false;

    //-------------------------------------------------------
    // Zoom and pan state
    //-------------------------------------------------------
    let zoom = hasSavedZoom ? Math.min(20, savedZoom) : 1;
    const hasSavedPan = Number.isFinite(storedState?.panX) && Number.isFinite(storedState?.panY);
    let panX = hasSavedPan ? storedState.panX : 0;
    let panY = hasSavedPan ? storedState.panY : 0;
    const hasSavedViewCenter =
        Number.isFinite(storedState?.viewCenterX) &&
        Number.isFinite(storedState?.viewCenterY);
    const savedViewCenterX = hasSavedViewCenter ? storedState.viewCenterX : 0.5;
    const savedViewCenterY = hasSavedViewCenter ? storedState.viewCenterY : 0.5;
    let restoreSavedViewCenterOnFirstScale = hasSavedViewCenter;
    let centerRestoredZoomOnFirstScale = hasSavedZoom && !hasSavedPan;

    //-------------------------------------------------------
    // Dragging state
    //-------------------------------------------------------
    let isDragging = false;
    let dragStartX = 0;
    let dragStartY = 0;
    let dragStartPanX = 0;
    let dragStartPanY = 0;
    let hasMoved = false;

    //-------------------------------------------------------
    // Get media dimensions
    //-------------------------------------------------------
    function getMediaWidth() {
        return isVideo ? media.videoWidth : media.naturalWidth;
    }

    function getMediaHeight() {
        return isVideo ? media.videoHeight : media.naturalHeight;
    }

    function isMediaReady() {
        if (isVideo) {
            return media.readyState >= 1 && media.videoWidth > 0;
        } else {
            return media.complete && media.naturalWidth > 0;
        }
    }

    //-------------------------------------------------------
    // Display constraint mode indicator
    //-------------------------------------------------------
    let currentIndicator = null;
    function showConstraintMode() {
        if (currentIndicator) {
            currentIndicator.remove();
        }

        const messages = [
            "View constraint: fit height",
            "View constraint: fit width"
        ];
        const indicator = document.createElement("div");
        indicator.textContent = messages[constraintMode];
        indicator.style.cssText = "position:fixed; bottom:20px; left:50%; transform:translateX(-50%); background:rgba(0,0,0,0.65); color:white; padding:8px 16px; border-radius:5px; font-family:sans-serif; font-size:14px; z-index:2147483647; pointer-events:none;";
        document.body.appendChild(indicator);
        currentIndicator = indicator;

        setTimeout(() => {
            if (indicator === currentIndicator) {
                indicator.remove();
                currentIndicator = null;
            }
        }, 900);
    }

    //-------------------------------------------------------
    // Small visible toast (used for N / L feedback)
    //-------------------------------------------------------
    let toastEl = null;
    let toastTimer = null;
    function showToast(text) {
        if (toastEl) {
            toastEl.remove();
            clearTimeout(toastTimer);
        }
        const el = document.createElement("div");
        el.textContent = text;
        const timelineTop = timeline?.box && timeline.box.style.display !== "none"
            ? timeline.box.getBoundingClientRect().top
            : null;
        const bottomOffset = Number.isFinite(timelineTop)
            ? Math.max(20, window.innerHeight - timelineTop + 8)
            : 90;
        el.style.cssText = "position:fixed; bottom:" + bottomOffset +
            "px; left:50%; transform:translateX(-50%); background:rgba(0,0,0,0.65); color:#fff; padding:8px 16px; border-radius:5px; font-family:sans-serif; font-size:14px; z-index:2147483647; pointer-events:none;";
        document.body.appendChild(el);
        toastEl = el;
        toastTimer = setTimeout(() => {
            el.remove();
            if (toastEl === el) toastEl = null;
        }, 900);
    }

    //-------------------------------------------------------
    // Video only: N toggles the custom loop timeline, not native controls.
    //-------------------------------------------------------
    function toggleOverlay() {
        loopOverlayVisible = !loopOverlayVisible;
        if (timeline?.box) {
            timeline.box.style.display = loopOverlayVisible ? "block" : "none";
            timeline.box.style.opacity = loopOverlayVisible && !overlaysIdle ? "1" : "0";
            timeline.box.style.pointerEvents = loopOverlayVisible && !overlaysIdle ? "auto" : "none";
        }
        showToast("Loop overlay: " + (loopOverlayVisible ? "ON" : "OFF"));
    }

    function toggleLoop() {
        media.loop = !media.loop;
        schedulePersistentSave();
        showToast("Whole-video loop: " + (media.loop ? "ON" : "OFF"));
    }

    // direction: +1 = louder, -1 = quieter
    function changeVolume(direction) {
        if (direction > 0 && media.muted) media.muted = false;
        const v = Math.round((media.volume + direction * VOLUME_STEP) * 100) / 100;
        media.volume = Math.max(0, Math.min(1, v));
        schedulePersistentSave();
        showToast("Volume: " + Math.round(media.volume * 100) + " %");
    }

    // direction: +1 = faster, -1 = slower
    function changeSpeed(direction, applyToAllLoops = false) {
        if (boostSources.size > 0) return; // temporary boost is active
        const r = Math.round((media.playbackRate + direction * SPEED_STEP) * 100) / 100;
        media.playbackRate = Math.max(SPEED_MIN, Math.min(SPEED_MAX, r));
        if (applyToAllLoops) {
            // Keyboard speed controls set a shared rate so selecting another
            // saved clip does not silently restore its previous per-loop rate.
            for (const loop of sectionLoops) loop.speed = media.playbackRate;
        } else {
            const activeLoop = getSelectedLoop();
            if (activeLoop) activeLoop.speed = media.playbackRate;
        }
        schedulePersistentSave();
        updateTimeline();
        showToast("Speed: " + media.playbackRate + "x");
    }

    // direction: +1 = next frame, -1 = previous frame. Pauses the video.
    // The target time is placed in the middle of the wanted frame (1.5 frame
    // durations ahead / 0.5 behind the current frame's timestamp), so small
    // errors in the measured frame duration or float rounding don't make it
    // land on the wrong frame.
    let lastFrameStepTime = 0;
    let frameStepBase = null;
    let lastFrameStepDirection = 0;

    // Shift+wheel: exactly one frame for each recognized wheel notch,
    // regardless of whether Ctrl or Alt is also held.
    const FRAME_WHEEL_DELTA = 100;
    let frameWheelAccumulator = 0;
    let frameWheelDirection = 0;

    function stepFrame(direction, isRepeat, requestedSteps = 1) {
        const now = performance.now();
        if (isRepeat && now - lastFrameStepTime < FRAME_REPEAT_MS) return;
        lastFrameStepTime = now;

        if (!media.paused) media.pause();

        const steps = Math.max(1, Math.floor(requestedSteps));
        const fd = getFrameDuration();
        const displayedFrame = lastFrameTime !== null ? lastFrameTime : media.currentTime;

        // Keep the intended frame position as the user holds the key or scrolls.
        // This avoids waiting for each seek/frame callback before the next input.
        if (frameStepBase === null || direction !== lastFrameStepDirection) {
            frameStepBase = displayedFrame;
        }

        const base = frameStepBase;
        const maxTime = isFinite(media.duration) ? Math.max(0, media.duration - fd * 0.1) : Infinity;
        const target = base + (direction > 0 ? steps + 0.5 : -(steps - 0.5)) * fd;
        media.currentTime = Math.max(0, Math.min(maxTime, target));

        frameStepBase = base + direction * steps * fd;
        lastFrameTime = frameStepBase;
        lastFrameStepDirection = direction;
    }

    function stepFramesFromWheel(delta, deltaMode, framesPerNotch = 1) {
        let amount = Math.abs(delta);

        if (deltaMode === 1) amount *= 40;
        else if (deltaMode === 2) amount *= window.innerHeight;

        if (!amount) return;

        // Wheel up advances; wheel down goes backwards.
        const direction = delta < 0 ? 1 : -1;

        if (direction !== frameWheelDirection) {
            frameWheelAccumulator = 0;
            frameWheelDirection = direction;
        }

        frameWheelAccumulator += amount;
        if (frameWheelAccumulator < FRAME_WHEEL_DELTA) return;

        // One recognized wheel notch advances one frame normally, or several
        // frames when Ctrl is held with Shift for faster frame scrubbing.
        frameWheelAccumulator = 0;
        stepFrame(direction, false, framesPerNotch);
    }

    //-------------------------------------------------------
    // Temporary speed boost while a key is held
    //  - V (hold)
    //  - Middle mouse button (hold)
    //  - Alt + Shift + Right
    // The speed from before is restored when the key is released.
    //-------------------------------------------------------
    const boostSources = new Set();
    let savedRate = 1;
    let boostStartedPlayback = false; // video was paused when the boost began

    // Shift raises V / middle mouse from 2x to 3x, also while already held.
    // (Alt+Shift+arrows contain Shift anyway and stay at 2x.)
    let shiftHeld = false;

    function boostRate(sources) {
        const canBeFast = ["v", "middlemouse", "mouse"].some((x) => sources.has(x));
        return shiftHeld && canBeFast ? BOOST_RATE_SHIFT : BOOST_RATE;
    }

    function trackShift(ev) {
        shiftHeld = ev.shiftKey;
        if (boostSources.size > 0 && media.playbackRate !== boostRate(boostSources)) {
            media.playbackRate = boostRate(boostSources);
            showToast("Speed: " + media.playbackRate + "x");
        }
        if (reverse && reverse.speed !== boostRate(reverseSources)) {
            reverse.speed = boostRate(reverseSources);
            showToast("Reverse: " + reverse.speed + "x");
        }
    }

    // Registered before the other handlers, so they already see the new state
    for (const type of ["keydown", "keyup", "mousedown"]) {
        window.addEventListener(type, trackShift, true);
    }

    function startBoost(source) {
        if (reverse || boostSources.has(source)) return;
        if (boostSources.size === 0) {
            savedRate = media.playbackRate;
            media.playbackRate = boostRate(new Set([source]));
            boostStartedPlayback = media.paused;
            if (media.paused) media.play().catch(() => {});
            showToast("Speed: " + media.playbackRate + "x");
        }
        boostSources.add(source);
    }

    function stopBoost(source) {
        if (!boostSources.delete(source)) return;
        if (boostSources.size === 0) {
            media.playbackRate = savedRate;
            if (boostStartedPlayback) media.pause();
            showToast("Speed: " + savedRate + "x");
        }
    }

    //-------------------------------------------------------
    // Alt+Shift+Left or Ctrl+middle mouse held: play backwards at BOOST_RATE.
    // Browsers don't support a negative playbackRate (except Safari), so this
    // seeks backwards step by step. There is no sound while doing so.
    //-------------------------------------------------------
    let reverse = null;
    const reverseSources = new Set(); // "keys" and/or "mouse"

    function startReverse(source) {
        if (boostSources.size > 0 || !isMediaReady()) return;
        reverseSources.add(source);
        if (reverse) return;
        const start = media.currentTime;
        const activeLoop = sectionLoopsEnabled ? getSelectedLoop() : null;
        reverse = {
            wasPlaying: !media.paused,
            target: start,
            last: performance.now(),
            lower: activeLoop ? activeLoop.start : 0
        };
        media.pause();
        reverse.speed = boostRate(reverseSources);
        showToast("Reverse: " + reverse.speed + "x");
        requestAnimationFrame(reverseStep);
    }

    function reverseStep() {
        if (!reverse) return;
        const now = performance.now();
        reverse.target -= Math.max(0, now - reverse.last) / 1000 * boostRate(reverseSources);
        reverse.last = Math.max(reverse.last, now);

        if (reverse.target <= reverse.lower) {
            const activeLoop = sectionLoopsEnabled ? getSelectedLoop() : null;
            const looping = media.loop || !!activeLoop;
            const upper = activeLoop ? activeLoop.end : media.duration;
            if (looping && isFinite(upper)) {
                reverse.target = upper - 0.05;
                reverse.lower = activeLoop ? activeLoop.start : 0;
            } else {
                reverse.target = reverse.lower;
            }
        }

        // Only seek once the previous seek is done, otherwise nothing is shown
        if (!media.seeking && media.currentTime !== reverse.target) {
            media.currentTime = Math.max(0, reverse.target);
        }
        requestAnimationFrame(reverseStep);
    }

    function stopReverse(source) {
        if (!reverseSources.delete(source) || reverseSources.size > 0) return;
        const resume = reverse.wasPlaying;
        reverse = null;
        if (resume) media.play().catch(() => {});
    }

    function togglePlay() {
        boostStartedPlayback = false; // a manual play/pause wins
        if (media.paused) {
            media.play().catch(() => {});
        } else {
            media.pause();
        }
    }

    media.addEventListener("play", () => {
        frameStepBase = null;
        lastFrameStepDirection = 0;
    });

    // Both listeners run in the capture phase and stop the event, so the browser's
    // own Space handling doesn't toggle play/pause a second time.
    window.addEventListener("keydown", (ev) => {
        if (ev.metaKey) return;

        // Shared image/video view shortcut: Alt+Shift+Up/Down zooms around
        // the viewport center. Keep this outside the video-only controls so
        // standalone images get the same persistent zoom behavior.
                // Alt + Shift + Up/Down: zoom in/out around the viewport center.
                if (ev.altKey && ev.shiftKey && !ev.ctrlKey &&
                    (ev.key === "ArrowUp" || ev.key === "ArrowDown")) {
                    switchToFreeMode();
                    const oldZoom = zoom;
                    const factor = ev.key === "ArrowUp" ? 1.1 : 1 / 1.1;
                    zoom *= factor;
                    if (constraintsEnabled) {
                        zoom = Math.max(getMinZoom(), Math.min(zoom, 20));
                    } else {
                        zoom = Math.max(0.05, Math.min(zoom, 20));
                    }
                    const anchorX = window.innerWidth / 2;
                    const anchorY = window.innerHeight / 2;
                    panX = anchorX + (panX - anchorX) * (zoom / oldZoom);
                    panY = anchorY + (panY - anchorY) * (zoom / oldZoom);
                    if (constraintsEnabled) constrainPan();
                    const activeLoop = isVideo ? getSelectedLoop() : null;
                    if (activeLoop) activeLoop.zoom = zoom;
                    scaleMedia();
                    schedulePersistentSave();
                    updateTimeline();
                    showToast("Zoom: " + zoom.toFixed(2) + "x");
                    ev.preventDefault();
                    ev.stopPropagation();
                    return;
                }

        if (!isVideo) return;

        // Space: play/pause
        if (ev.key === " " && !ev.ctrlKey && !ev.altKey && !ev.shiftKey) {
            if (!ev.repeat) togglePlay();
            ev.preventDefault();
            ev.stopPropagation();
            return;
        }

        // V: boost while held
        if (ev.key.toLowerCase() === "v" && !ev.ctrlKey && !ev.altKey) {
            startBoost("v");
            ev.preventDefault();
            ev.stopPropagation();
            return;
        }

        // Alt + Left/Right: adjust the shared playback speed for all saved clips.
        if (ev.altKey && !ev.shiftKey && !ev.ctrlKey &&
            (ev.key === "ArrowLeft" || ev.key === "ArrowRight")) {
            changeSpeed(ev.key === "ArrowRight" ? 1 : -1, true);
            ev.preventDefault();
            ev.stopPropagation();
            return;
        }

        // Alt + Shift + Left: backwards while held
        if (ev.key === "ArrowLeft" && ev.altKey && ev.shiftKey && !ev.ctrlKey) {
            startReverse("keys");
            ev.preventDefault();
            ev.stopPropagation();
            return;
        }

        // Alt + Shift + Right: boost while held
        if (ev.key === "ArrowRight" && ev.altKey && ev.shiftKey && !ev.ctrlKey) {
            startBoost("altshiftright");
            ev.preventDefault();
            ev.stopPropagation();
        }
    }, true);

    window.addEventListener("keyup", (ev) => {
        if (ev.key === "," || ev.key === ".") {
            frameStepBase = null;
            lastFrameStepDirection = 0;
        }
        if (!isVideo) return;

        if (ev.key === " ") {
            ev.preventDefault();
            ev.stopPropagation();
            return;
        }

        if (ev.key.toLowerCase() === "v") stopBoost("v");

        if (ev.key === "ArrowLeft" || ev.key === "Alt" || ev.key === "Shift") {
            stopReverse("keys");
        }

        // Releasing the arrow key or either modifier ends the Alt+Shift+Right boost
        if (ev.key === "ArrowRight" || ev.key === "Alt" || ev.key === "Shift") {
            stopBoost("altshiftright");
        }
    }, true);

    // Don't stay boosted if the window loses focus while a key is held
    window.addEventListener("blur", () => {
        stopBoost("v");
        stopBoost("middlemouse");
        stopBoost("altshiftright");
        stopReverse("keys");
        stopReverse("mouse");
        // Flush the current image/video view when Firefox loses focus or closes.
        savePersistentState();
    });

    // Middle mouse button: boost while held, with Ctrl: backwards while held. preventDefault stops the browser's
    // autoscroll (and opening a new tab if the video is wrapped in a link).
    window.addEventListener("mousedown", (ev) => {
        if (!isVideo || ev.button !== 1) return;
        if (ev.ctrlKey) startReverse("mouse");
        else startBoost("middlemouse");
        ev.preventDefault();
    }, true);

    window.addEventListener("mouseup", (ev) => {
        if (ev.button !== 1) return;
        stopBoost("middlemouse");
        stopReverse("mouse");
        ev.preventDefault();
    }, true);

    window.addEventListener("auxclick", (ev) => {
        if (isVideo && ev.button === 1) ev.preventDefault();
    }, true);

    //-------------------------------------------------------
    // B: show the key map temporarily (B again or Esc closes it)
    //-------------------------------------------------------
    let keyMapEl = null;
    let keyMapTimer = null;

    function hideKeyMap() {
        clearTimeout(keyMapTimer);
        if (keyMapEl) keyMapEl.remove();
        keyMapEl = null;
    }

    function showKeyMap() {
        const videoKeys = [
            ["Space", "Play / pause"],
            ["Hold V / Middle mouse / Ctrl+Shift+→", BOOST_RATE + "x speed"],
            ["Hold Ctrl+Shift+← / Ctrl+Middle mouse", BOOST_RATE + "x backwards"],
            ["Shift + V / Middle / Ctrl+Middle", BOOST_RATE_SHIFT + "x (same direction)"],
            ["Wheel", "Playback speed"],
            ["Shift+Wheel", "Previous / next frame (one at a time)"],
            ["Ctrl+Wheel", "Zoom"],
            ["Alt+Wheel", "Pan vertically"],
            ["Ctrl+B", "Split the selected loop at the playhead"],
            ["↑ ↓ / Ctrl+← →", "Volume"],
            ["Ctrl + double ← / →", "Volume 0 / max"],
            ["← → (overlay off)", "Seek " + SEEK_STEP + " s (Shift: " + SEEK_STEP_SHORT + " s)"],
            [", .", "Previous / next frame"],
            ["N", "Loop timeline overlay on/off"],
            ["L", "Whole-video loop on/off"],
            ["X / 9, then C / 6", "Create a loop; C/6 again starts the next one 1 frame later"],
            ["Click loop chip", "Select loop; apply its own speed and zoom"],
            ["Shift+click loop range", "Switch to that loop and apply its speed/zoom"],
            ["Left half of tab / Ctrl+click tab", "Toggle sequence inclusion; none checked means all"],
            ["× on a loop chip", "Remove that loop"],
            ["Shift+6 / Ctrl+9 / Shift+Z", "Cycle: off → loop selection → loop selected"],
            ["Shift+X / Shift+C", "Clear all section loops"],
            ["Drag selected markers", "Move loop start / end (Shift: fine)"],
            ["Ctrl+Shift+← →", "Pan horizontally"],
            ["Ctrl+↑ ↓", "Pan vertically (+Shift: fine)"]
        ];

        const imageKeys = [
            ["Wheel", "Zoom (Shift: fine)"],
            ["Alt+Wheel", "Pan vertically (Shift: fine)"],
            ["Alt+Shift+↑ ↓", "Zoom in / out"],
            ["← →", "Pan horizontally (Shift: fine)"],
            ["Ctrl+← →", "Pan vertically (Shift: fine)"],
            ["Ctrl+↑ ↓", "Pan vertically (Shift: fine)"]
        ];

        const commonKeys = [
            ["Right drag / Ctrl+drag", "Pan"],
            ["Left click", isVideo ? "Play / pause + constraints on/off" : "Constraints on/off"],
            ["Right click", "Switch constraint axis"],
            ["Ctrl+Right click", "Constrain all edges"],
            ["Alt+Right click", "Free mode on/off"],
            ["B / Esc", "Close this key map"],
            ["F5", "Reset settings, keep loop chapters"]
        ];

        const box = document.createElement("div");

        box.style.cssText =
            "position:fixed; top:50%; left:50%; " +
            "transform:translate(-50%,-50%); " +
            "display:grid; grid-template-columns:auto auto; " +
            "gap:0.3em 1.5em; width:max-content; " +
            "max-width:95vw; max-height:95vh; overflow:hidden; " +
            "box-sizing:border-box; background:rgba(0,0,0,0.65); " +
            "color:#fff; padding:1.2em 1.6em; border-radius:8px; " +
            "font-family:sans-serif; font-size:min(14px,2.2vh); " +
            "z-index:2147483647; pointer-events:none;";

        for (const [key, action] of [
            ...(isVideo ? videoKeys : imageKeys),
            ...commonKeys
        ]) {
            const k = document.createElement("b");
            k.textContent = key;

            const a = document.createElement("span");
            a.textContent = action;

            box.append(k, a);
        }

        document.body.appendChild(box);

        keyMapEl = box;

        keyMapTimer = setTimeout(
            hideKeyMap,
            KEYMAP_MS
        );
    }

    window.addEventListener("keydown", ev => {
        if (
            ev.ctrlKey ||
            ev.altKey ||
            ev.metaKey
        ) {
            return;
        }

        if (ev.key.toLowerCase() === "b") {
            if (!ev.repeat) {
                if (keyMapEl) {
                    hideKeyMap();
                } else {
                    showKeyMap();
                }
            }

            ev.preventDefault();
        } else if (ev.key === "Escape") {
            hideKeyMap();
        }
    });

    //-------------------------------------------------------
    // Volume keys
    //-------------------------------------------------------
    window.addEventListener("keydown", ev => {
        if (
            !isVideo ||
            ev.altKey ||
            ev.metaKey ||
            ev.shiftKey
        ) {
            return;
        }

        let direction = 0;

        if (!ev.ctrlKey) {
            if (ev.key === "ArrowUp") {
                direction = 1;
            } else if (ev.key === "ArrowDown") {
                direction = -1;
            }
        } else {
            if (ev.key === "ArrowRight") {
                direction = 1;
            } else if (ev.key === "ArrowLeft") {
                direction = -1;
            }
        }

        if (direction === 0) return;

        let isDouble = false;

        if (ev.ctrlKey && !ev.repeat) {
            const now = performance.now();

            isDouble =
                ev.key === lastVolumeKey &&
                now - lastVolumeKeyTime < DOUBLE_PRESS_MS;

            lastVolumeKey = isDouble ? "" : ev.key;
            lastVolumeKeyTime = now;
        }

        if (isDouble) {
            if (direction > 0) {
                media.muted = false;
            }

            media.volume = direction > 0 ? 1 : 0;

            showToast(
                "Volume: " +
                Math.round(media.volume * 100) +
                " %"
            );
        } else {
            changeVolume(direction);
        }

        ev.preventDefault();
        ev.stopPropagation();
    }, true);

    //-------------------------------------------------------
    // Native controls click zone
    //-------------------------------------------------------
    function isInControlsZone(ev) {
        if (!isVideo || !media.controls) return false;

        const r = media.getBoundingClientRect();

        return (
            ev.clientY >= r.bottom - CONTROLS_ZONE_PX &&
            ev.clientY <= r.bottom
        );
    }

    //-------------------------------------------------------
    // Centered scaling
    //-------------------------------------------------------
    function scaleMedia() {
        if (!isMediaReady()) return;

        const winW = window.innerWidth;
        const winH = window.innerHeight;

        const w = getMediaWidth();
        const h = getMediaHeight();

        // Restore magnification and saved pan position once after reload.
        // Older saved states without pan coordinates are centered in the viewport.
        if (centerRestoredZoomOnFirstScale) {
            panX = (winW - w * zoom) / 2;
            panY = (winH - h * zoom) / 2;
            centerRestoredZoomOnFirstScale = false;
        }

        let scale = 1;

        if (mode === 0) {
            scale = Math.max(winW / w, winH / h);
        }

        if (mode === 1) {
            scale = winH / h;
        }

        if (mode === 3) {
            scale = winW / w;
        }

        // In fit modes, "constrain all edges" means use the cover scale
        // rather than leaving the unconstrained axis with empty space.
        // Free mode applies the same rule through getMinZoom() below.
        if (mode !== 2 && constraintsEnabled && constraintModeAll) {
            scale = Math.max(winW / w, winH / h);
        }

        if (mode !== 2) {
            zoom = scale;
            panX = (winW - w * zoom) / 2;
            panY = (winH - h * zoom) / 2;
            restoreSavedViewCenterOnFirstScale = false;
        } else {
            // Restore the same source-image point at the viewport center even
            // when Firefox reopens with a different window size or display scale.
            if (restoreSavedViewCenterOnFirstScale) {
                panX = winW / 2 - savedViewCenterX * w * zoom;
                panY = winH / 2 - savedViewCenterY * h * zoom;
                restoreSavedViewCenterOnFirstScale = false;
            }

            if (constraintsEnabled) {
            // Saved free-mode coordinates can belong to a previous viewport.
            // Revalidate the restored zoom and pan against the current video
            // dimensions and window before applying them, otherwise a reload
            // can leave the video almost entirely outside the visible area.
            const minZoom = getMinZoom();
            if (zoom < minZoom) {
                const centerX = winW / 2;
                const centerY = winH / 2;
                panX = centerX + (panX - centerX) * (minZoom / zoom);
                panY = centerY + (panY - centerY) * (minZoom / zoom);
                zoom = minZoom;
            }
            constrainPan();
            }
        }

        if (isVideo) {
            // Videos: scale via real element size, translate via transform.
            // A transform: scale() would also scale the native control bar
            // (tiny when zoomed out, huge when zoomed in, bottom edge often
            // off-screen). With the real size the bar keeps its normal size
            // and sits exactly on the video's bottom edge, which the
            // top/bottom constraint pins to the window edge.
            // zoom / panX / panY mean exactly the same as for images, so
            // getMinZoom() and constrainPan() work unchanged.
            forceStyle("width", (w * zoom) + "px");
            forceStyle("height", (h * zoom) + "px");
            forceStyle("transform", `translate(${panX}px, ${panY}px)`);
        } else {
            forceStyle("width", w + "px");
            forceStyle("height", h + "px");
            forceStyle("transform", `translate(${panX}px, ${panY}px) scale(${zoom})`);
        }

        updateTimeline();

        // Remember what the browser actually stored (normalized values)
        appliedStyle = {
            position: media.style.position,
            width: media.style.width,
            height: media.style.height,
            transform: media.style.transform
        };

        // Keep the selected loop's own zoom in sync with all effective zoom changes.
        const activeLoop = isVideo ? getSelectedLoop() : null;
        if (activeLoop) activeLoop.zoom = zoom;

        schedulePersistentSave();
    }

    //-------------------------------------------------------
    // Self-healing: if anything else changes the element's inline
    // geometry (e.g. when the video controls are toggled), restore it.
    // Comparing against the stored values prevents loops.
    //-------------------------------------------------------
    let appliedStyle = null;

    function reapplyIfChanged() {
        if (!appliedStyle || !isMediaReady()) return;

        if (
            media.style.position !== appliedStyle.position ||
            media.style.width !== appliedStyle.width ||
            media.style.height !== appliedStyle.height ||
            media.style.transform !== appliedStyle.transform
        ) {
            applyBaseStyle();
            scaleMedia();
        }
    }

    new MutationObserver(reapplyIfChanged).observe(media, {
        attributes: true,
        attributeFilter: ["style", "width", "height", "controls"]
    });

    //-------------------------------------------------------
    // Switch to free mode and preserve current view
    //-------------------------------------------------------
    function switchToFreeMode() {
        if (mode === 2) return;

        const rect = media.getBoundingClientRect();
        const currentZoom = rect.width / getMediaWidth();

        mode = 2;
        zoom = currentZoom;
        panX = rect.left;
        panY = rect.top;
        scaleMedia();
        showToast("View mode: FREE");
    }

    //-------------------------------------------------------
    // Resize handler
    //-------------------------------------------------------
    window.addEventListener("resize", () => {
        if (mode !== 2) {
            scaleMedia();
        } else {
            if (constraintsEnabled) {
                const rect = media.getBoundingClientRect();
                const centerX = rect.left + rect.width / 2;
                const centerY = rect.top + rect.height / 2;

                const minZoom = getMinZoom();
                const newZoom = Math.max(zoom, minZoom);

                if (newZoom !== zoom) {
                    const mediaCenterX = getMediaWidth() / 2;
                    const mediaCenterY = getMediaHeight() / 2;

                    panX = centerX - mediaCenterX * newZoom;
                    panY = centerY - mediaCenterY * newZoom;

                    zoom = newZoom;
                }

                constrainPan();
                scaleMedia();
            }
        }
    });

    //-------------------------------------------------------
    // Ctrl+9 and Shift+6: cycle section-loop playback mode.
    // Support both the number row and numpad, and capture before the page
    // can intercept either shortcut. Shift+Z remains another alternative.
    //-------------------------------------------------------
    window.addEventListener("keydown", ev => {
        const isCtrlNine = ev.ctrlKey &&
            (ev.code === "Digit9" || ev.code === "Numpad9" || ev.key === "9");
        const isShiftSix = ev.shiftKey &&
            (ev.code === "Digit6" || ev.code === "Numpad6" || ev.key === "^" || ev.key === "&");
        if (!isVideo || (!isCtrlNine && !isShiftSix) ||
            (isCtrlNine && (ev.shiftKey || ev.altKey || ev.metaKey)) ||
            (isShiftSix && (ev.ctrlKey || ev.altKey || ev.metaKey))) return;

        if (!ev.repeat) toggleSectionLoops();
        ev.preventDefault();
        ev.stopImmediatePropagation();
    }, true);

    //-------------------------------------------------------
    // Key handler (arrow keys + video hotkeys)
    //-------------------------------------------------------
    window.addEventListener("keydown", (ev) => {
        if (isVideo && ev.ctrlKey && !ev.altKey && !ev.metaKey &&
            !ev.shiftKey && ev.key.toLowerCase() === "v") {
            if (!ev.repeat) splitSelectedLoopAtCurrentTime();
            ev.preventDefault();
            ev.stopPropagation();
            return;
        }

        if (
            isVideo &&
            !ev.ctrlKey &&
            !ev.altKey &&
            !ev.metaKey
        ) {
            const key = ev.key.toLowerCase();

            // N: toggle the custom loop timeline overlay
            if (key === "n") {
                if (!ev.repeat) toggleOverlay();
                ev.preventDefault();
                return;
            }

            // L: toggle whole-video native loop
            if (key === "l") {
                if (!ev.repeat) toggleLoop();
                ev.preventDefault();
                return;
            }

            // Shift+Z: alternative shortcut for cycling section-loop playback mode (Ctrl+9 handled in capture phase)
            if (key === "z" && ev.shiftKey) {
                if (!ev.repeat) toggleSectionLoops();
                ev.preventDefault();
                ev.stopPropagation();
                return;
            }

            // X/9: start a loop; C/6 closes it, or starts the next one after the prior end.
            if (["x", "c", "6", "9"].includes(key)) {
                if (!ev.repeat) {
                    if ((key === "x" || key === "c") && ev.shiftKey) clearLoopPoints();
                    else if (!ev.shiftKey) setLoopPoint(key === "x" || key === "9");
                }
                ev.preventDefault();
                return;
            }

            // , = previous frame, . = next frame
            if (
                !ev.shiftKey &&
                (ev.key === "," || ev.key === ".")
            ) {
                stepFrame(
                    ev.key === "." ? 1 : -1,
                    ev.repeat
                );

                ev.preventDefault();
                return;
            }

            // Overlay hidden: Left/Right skip back/forward by SEEK_STEP seconds,
            // Shift + Left/Right by SEEK_STEP_SHORT seconds
            if (
                !media.controls &&
                (
                    ev.key === "ArrowLeft" ||
                    ev.key === "ArrowRight"
                )
            ) {
                // A held key fires ~30 seeks/s; that many seeks in a row can leave
                // the audio silent or stuttering, so repeats are limited.
                const now = performance.now();

                if (
                    ev.repeat &&
                    now - lastSeekTime < SEEK_REPEAT_MS
                ) {
                    ev.preventDefault();
                    return;
                }

                lastSeekTime = now;

                const step = ev.shiftKey
                    ? SEEK_STEP_SHORT
                    : SEEK_STEP;

                const delta =
                    ev.key === "ArrowLeft"
                        ? -step
                        : step;

                let target = media.currentTime + delta;

                if (isFinite(media.duration)) {
                    target = Math.min(
                        media.duration,
                        target
                    );
                }

                media.currentTime = Math.max(0, target);

                showToast(
                    (delta < 0 ? "−" : "+") +
                    step +
                    " s"
                );

                ev.preventDefault();
                return;
            }
        }

        if (isVideo) {
            // For videos: Ctrl+Shift+Left/Right for horizontal, Ctrl+Up/Down for vertical
            // (Ctrl+Left/Right is volume, Alt+Shift+Right is the speed boost)
            if (
                ["ArrowLeft", "ArrowRight"].includes(ev.key) &&
                ev.ctrlKey &&
                ev.shiftKey &&
                !ev.altKey
            ) {
                switchToFreeMode();
                const step = 50;

                if (ev.key === "ArrowLeft") {
                    panX -= step;
                } else {
                    panX += step;
                }

                if (constraintsEnabled) {
                    constrainPan();
                }

                scaleMedia();
                schedulePersistentSave();
                ev.preventDefault();
            } else if (
                ["ArrowUp", "ArrowDown"].includes(ev.key) &&
                ev.ctrlKey &&
                !ev.altKey
            ) {
                switchToFreeMode();

                // Fine step with Shift (like everywhere else)
                const step = ev.shiftKey ? 10 : 50;

                if (ev.key === "ArrowUp") {
                    panY -= step;
                } else {
                    panY += step;
                }

                if (constraintsEnabled) {
                    constrainPan();
                }

                scaleMedia();
                schedulePersistentSave();
                ev.preventDefault();
            }
        } else {
            // Images retain their original arrow bindings and also support the
            // video viewer's Ctrl+Up/Down vertical-pan shortcut.
            if (["ArrowLeft", "ArrowRight"].includes(ev.key)) {
                switchToFreeMode();

                const step = ev.shiftKey ? 10 : 50;

                if (ev.ctrlKey) {
                    if (ev.key === "ArrowLeft") panY -= step;
                    else panY += step;
                } else {
                    if (ev.key === "ArrowLeft") panX -= step;
                    else panX += step;
                }

                if (constraintsEnabled) constrainPan();
                scaleMedia();
                schedulePersistentSave();
                ev.preventDefault();
            } else if (
                ev.ctrlKey &&
                !ev.altKey &&
                ["ArrowUp", "ArrowDown"].includes(ev.key)
            ) {
                switchToFreeMode();

                const step = ev.shiftKey ? 10 : 50;
                if (ev.key === "ArrowUp") panY -= step;
                else panY += step;

                if (constraintsEnabled) constrainPan();
                scaleMedia();
                schedulePersistentSave();
                ev.preventDefault();
            }
        }
    });

    //-------------------------------------------------------
    // Calculate minimum zoom based on constraint mode
    //-------------------------------------------------------
    function getMinZoom() {
        const winW = window.innerWidth;
        const winH = window.innerHeight;

        const mediaW = getMediaWidth();
        const mediaH = getMediaHeight();

        if (constraintModeAll) {
            return Math.max(
                winW / mediaW,
                winH / mediaH
            );
        }

        if (constraintMode === 0) {
            return winH / mediaH;
        } else {
            return winW / mediaW;
        }
    }

    //-------------------------------------------------------
    // Constrain pan based on constraint mode
    //-------------------------------------------------------
    function constrainPan() {
        const winW = window.innerWidth;
        const winH = window.innerHeight;

        const mediaW = getMediaWidth() * zoom;
        const mediaH = getMediaHeight() * zoom;

        if (
            constraintModeAll ||
            constraintMode === 0
        ) {
            const maxPanY = 0;
            const minPanY = Math.min(0, winH - mediaH);

            panY = Math.max(
                minPanY,
                Math.min(maxPanY, panY)
            );
        }

        if (
            constraintModeAll ||
            constraintMode === 1
        ) {
            const maxPanX = 0;
            const minPanX = Math.min(0, winW - mediaW);

            panX = Math.max(
                minPanX,
                Math.min(maxPanX, panX)
            );
        }
    }

    //-------------------------------------------------------
    // Mouse wheel: Shift steps frames on video, plain wheel changes video speed,
    // Ctrl+wheel zooms, and Alt+wheel pans.
    //-------------------------------------------------------
    window.addEventListener("wheel", (ev) => {
        // With Shift held, some browsers report the wheel as deltaX instead of deltaY.
        const delta = ev.deltaY !== 0 ? ev.deltaY : ev.deltaX;

        // Shift+wheel steps one frame per notch. Ctrl+Shift+wheel skips
        // five frames per notch for faster scrubbing; Alt+Shift stays single-frame.
        if (isVideo && ev.shiftKey) {
            stepFramesFromWheel(delta, ev.deltaMode, ev.ctrlKey ? 5 : 1);
            ev.preventDefault();
            return;
        }

        // Unmodified wheel on video remains the playback-speed control.
        if (isVideo && !ev.ctrlKey && !ev.altKey) {
            const now = performance.now();
            if (delta !== 0 && now - lastSpeedTime >= SPEED_WHEEL_MS) {
                lastSpeedTime = now;
                changeSpeed(delta < 0 ? 1 : -1);
            }
            ev.preventDefault();
            return;
        }

        // Capture free-mode state BEFORE switchToFreeMode() syncs from DOM.
        const alreadyFree = (mode === 2);
        switchToFreeMode();

        if (ev.altKey) {
            // Alt + wheel: pan vertically.
            const step = ev.shiftKey ? 10 : 50;
            if (delta < 0) panY += step;
            else panY -= step;

            if (constraintsEnabled) constrainPan();
            scaleMedia();
            schedulePersistentSave();
        } else {
            // Ctrl + wheel (or unmodified image wheel): zoom around the cursor.
            const oldZoom = zoom;
            const fineZoom = ev.shiftKey;
            const zoomFactor = fineZoom ? 1.02 : 1.1;

            if (delta < 0) zoom *= zoomFactor;
            else zoom /= zoomFactor;

            if (constraintsEnabled) {
                const minZoom = getMinZoom();
                zoom = Math.max(minZoom, Math.min(zoom, 20));
            } else {
                zoom = Math.min(zoom, 20);
            }

            // Use cursor anchor when already in free mode; screen center when
            // transitioning from fit mode to avoid a visible first-scroll jump.
            const anchorX = alreadyFree ? ev.clientX : window.innerWidth / 2;
            const anchorY = alreadyFree ? ev.clientY : window.innerHeight / 2;

            panX = anchorX + (panX - anchorX) * (zoom / oldZoom);
            panY = anchorY + (panY - anchorY) * (zoom / oldZoom);

            if (constraintsEnabled) constrainPan();

            const activeLoop = isVideo ? getSelectedLoop() : null;
            if (activeLoop) activeLoop.zoom = zoom;

            scaleMedia();
            schedulePersistentSave();
            updateTimeline();
            showToast("Zoom: " + zoom.toFixed(2) + "x");
        }

        ev.preventDefault();
    }, { passive: false });

    //-------------------------------------------------------
    // Video, overlay on: make sure a left click really toggles play/pause.
    // Right after opening a video the browser's own click-to-play can fail
    // to react (it works again once e.g. Space was used). So after the click
    // we check whether the play state changed; if not, we toggle it ourselves.
    // If the browser did toggle, nothing happens (no double toggle).
    //-------------------------------------------------------
    const CLICK_CHECK_MS = 200;

    let clickCheck = null;
    let clickCheckTimer = null;

    media.addEventListener("click", (ev) => {
        if (!isVideo || !clickCheck || ev.button !== 0) return;

        const check = clickCheck;
        clickCheck = null;

        clearTimeout(clickCheckTimer);

        clickCheckTimer = setTimeout(() => {
            if (media.paused !== check.wasPaused) return;

            if (media.paused) {
                media.play().catch(() => {});
            } else {
                media.pause();
            }
        }, CLICK_CHECK_MS);
    });

    //-------------------------------------------------------
    // Mouse drag to pan (right-click OR ctrl+left-click)
    // Right-click without drag toggles constraint mode
    //-------------------------------------------------------
    media.addEventListener("mousedown", (ev) => {
        if (ev.button === 0 && !ev.altKey && !ev.ctrlKey) {
            clickCheck = null;

            if (isInControlsZone(ev)) return;

            if (isVideo && media.controls) {
                clickCheck = {
                    wasPaused: media.paused
                };
            }

            if (isVideo && !media.controls) {
                if (media.paused) {
                    media.play().catch(() => {});
                } else {
                    media.pause();
                }
            }

            constraintsEnabled = !constraintsEnabled;
            schedulePersistentSave();
            showToast("Edge constraints: " + (constraintsEnabled ? "ON" : "OFF"));

            if (constraintsEnabled) {
                if (mode === 2) {
                    const minZoom = getMinZoom();

                    if (zoom < minZoom) {
                        const rect = media.getBoundingClientRect();

                        const centerX =
                            rect.left + rect.width / 2;

                        const centerY =
                            rect.top + rect.height / 2;

                        const mediaCenterX =
                            getMediaWidth() / 2;

                        const mediaCenterY =
                            getMediaHeight() / 2;

                        zoom = minZoom;

                        panX =
                            centerX -
                            mediaCenterX * zoom;

                        panY =
                            centerY -
                            mediaCenterY * zoom;
                    }

                    constrainPan();
                    scaleMedia();
                }
            }

            ev.preventDefault();
            return;
        }

        if (ev.button === 2 && ev.altKey) {
            mode = 2;

            if (!constraintsFree) {
                savedConstraintsEnabled = constraintsEnabled;
                savedConstraintModeAll = constraintModeAll;

                constraintsEnabled = false;
                constraintModeAll = false;
                constraintsFree = true;

                schedulePersistentSave();
            } else {
                constraintsEnabled = savedConstraintsEnabled;
                constraintModeAll = savedConstraintModeAll;
                constraintsFree = false;

                schedulePersistentSave();

                if (constraintsEnabled && mode === 2) {
                    constrainPan();
                    scaleMedia();
                }
            }
            showToast("Free pan mode: " + (constraintsFree ? "ON" : "OFF"));

            ev.preventDefault();
            return;
        }

        if (ev.button === 2 && ev.ctrlKey) {
            constraintModeAll = !constraintModeAll;
            schedulePersistentSave();

            if (constraintModeAll) {
                lastConstraintMode = constraintMode;

                if (constraintsEnabled) {
                    if (mode === 2) {
                        const minZoom = getMinZoom();

                        if (zoom < minZoom) {
                            const rect = media.getBoundingClientRect();

                            const centerX =
                                rect.left + rect.width / 2;

                            const centerY =
                                rect.top + rect.height / 2;

                            zoom = minZoom;

                            panX =
                                centerX -
                                getMediaWidth() / 2 * zoom;

                            panY =
                                centerY -
                                getMediaHeight() / 2 * zoom;
                        }

                        constrainPan();
                    }
                    // Recalculate fit modes immediately too. Without this,
                    // toggling all-edge constraints only changed the saved
                    // flag while the image kept its previous fit dimensions.
                    scaleMedia();
                }
            } else {
                constraintMode = lastConstraintMode;

                if (constraintsEnabled) {
                    if (mode === 2) constrainPan();
                    // Restore the chosen single-axis fit when all-edge mode
                    // is switched off, without forcing a view-mode change.
                    scaleMedia();
                }
            }
            showToast("Constrain all edges: " + (constraintModeAll ? "ON" : "OFF"));

            ev.preventDefault();
            return;
        }

        if (
            (ev.button === 2 && !ev.ctrlKey) ||
            (ev.button === 0 && ev.ctrlKey)
        ) {
            switchToFreeMode();

            isDragging = true;
            hasMoved = false;

            dragStartX = ev.clientX;
            dragStartY = ev.clientY;

            dragStartPanX = panX;
            dragStartPanY = panY;

            media.style.cursor = "grabbing";

            ev.preventDefault();
        }
    });

    window.addEventListener("mousemove", (ev) => {
        if (!isDragging) return;

        const deltaX = ev.clientX - dragStartX;
        const deltaY = ev.clientY - dragStartY;

        if (
            Math.abs(deltaX) > 3 ||
            Math.abs(deltaY) > 3
        ) {
            hasMoved = true;
        }

        panX = dragStartPanX + deltaX;
        panY = dragStartPanY + deltaY;

        if (
            (deltaX !== 0 || deltaY !== 0) &&
            constraintsEnabled
        ) {
            constrainPan();
        }

        scaleMedia();
    });

    window.addEventListener("mouseup", (ev) => {
        if (isDragging) {
            isDragging = false;
            media.style.cursor = "grab";

            if (ev.button === 2 && !hasMoved) {
                if (!constraintsEnabled) {
                    constraintsEnabled = true;
                }

                constraintMode = (constraintMode + 1) % 2;
                showConstraintMode();

                if (mode === 2) {
                    const rect = media.getBoundingClientRect();

                    const centerX =
                        rect.left + rect.width / 2;

                    const centerY =
                        rect.top + rect.height / 2;

                    const mediaCenterX =
                        getMediaWidth() / 2;

                    const mediaCenterY =
                        getMediaHeight() / 2;

                    const requiredZoom = getMinZoom();

                    zoom = requiredZoom;

                    panX =
                        centerX -
                        mediaCenterX * zoom;

                    panY =
                        centerY -
                        mediaCenterY * zoom;

                    constrainPan();
                    scaleMedia();
                }
            } else if (hasMoved && constraintsEnabled) {
                const minZoom = getMinZoom();

                if (zoom < minZoom) {
                    const rect = media.getBoundingClientRect();

                    const centerX =
                        rect.left + rect.width / 2;

                    const centerY =
                        rect.top + rect.height / 2;

                    const mediaCenterX =
                        getMediaWidth() / 2;

                    const mediaCenterY =
                        getMediaHeight() / 2;

                    zoom = minZoom;

                    panX =
                        centerX -
                        mediaCenterX * zoom;

                    panY =
                        centerY -
                        mediaCenterY * zoom;
                }

                constrainPan();
                scaleMedia();
            }

            // In fit modes, a right-click can change the constraint axis
            // without calling scaleMedia(), so save the interaction explicitly.
            schedulePersistentSave();
        }
    });

    //-------------------------------------------------------
    // Prevent context menu on media
    //-------------------------------------------------------
    media.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
    });

    //-------------------------------------------------------
    // F5: reset all settings but keep loop chapter positions.
    // Per-loop speed and zoom return to defaults; chapter start/end remain.
    //-------------------------------------------------------
    function resetSettingsKeepLoopChapters() {
        const defaultFitZoom = isMediaReady()
            ? Math.max(
                window.innerWidth / getMediaWidth(),
                window.innerHeight / getMediaHeight()
            )
            : 1;

        for (const loop of sectionLoops) {
            loop.speed = 1;
            loop.zoom = defaultFitZoom;
        }

        // Preserve saved chapters but restore the default OFF loop mode.
        sectionLoopMode = "off";
        sectionLoopsEnabled = false;
        sectionLoopModeUserSet = false;
        sectionLoopModeManual = false;
        pendingLoopStart = null;

        // Reset general playback preferences.
        overlayOn = false;

        if (isVideo) {
            media.pause();
            media.controls = false;
            media.loop = true;
            media.playbackRate = 1;
            media.volume = VOLUME_START;
            media.muted = false;
        }

        // Reset all display/view preferences, including zoom.
        mode = 0;
        zoom = 1;
        panX = 0;
        panY = 0;
        centerRestoredZoomOnFirstScale = false;

        constraintsEnabled = true;
        constraintMode =
            window.innerHeight > window.innerWidth ? 0 : 1;

        constraintModeAll = false;
        lastConstraintMode = constraintMode;
        constraintsFree = false;
        savedConstraintsEnabled = true;
        savedConstraintModeAll = false;

        // Clear transient frame/seek state.
        frameStepBase = null;
        lastFrameStepDirection = 0;
        frameWheelAccumulator = 0;
        frameWheelDirection = 0;
        loopSeekPending = false;

        if (isMediaReady()) {
            scaleMedia();
        } else {
            updateTimeline();
        }

        savePersistentState();
        showToast("Settings reset. Loop chapters preserved.");
    }

    // Use capture phase to prevent the browser's hard-reload shortcut.
    window.addEventListener("keydown", ev => {
        if (
            !ev.shiftKey &&
            !ev.ctrlKey &&
            !ev.altKey &&
            !ev.metaKey &&
            (ev.key === "F5" || ev.code === "F5")
        ) {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            resetSettingsKeepLoopChapters();
        }
    }, true);

    //-------------------------------------------------------
    // Initial scaling
    //-------------------------------------------------------
    function ensureScaling() {
        if (isMediaReady()) {
            scaleMedia();

            // Reload the page only once after the first run
            if (isFirstRun) {
                sessionStorage.setItem('imageAutoScalerReloaded', 'true');
                setTimeout(() => window.location.reload(), 100);
            }
        } else {
            const eventName = isVideo
                ? "loadedmetadata"
                : "load";

            media.addEventListener(eventName, () => {
                scaleMedia();

                if (isFirstRun) {
                    sessionStorage.setItem('imageAutoScalerReloaded', 'true');
                    setTimeout(() => window.location.reload(), 100);
                }
            }, { once: true });
        }
    }

    ensureScaling();

    document.addEventListener("visibilitychange", () => {
        if (!document.hidden && isMediaReady()) {
            scaleMedia();
        }
    });
})();
