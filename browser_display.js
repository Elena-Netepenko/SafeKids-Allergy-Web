/* Host display glue. No game state, storage, network calls, or third-party code. */
(() => {
    "use strict";

    // Godot 4.5.2 starts both worklet loads inside engine initialization. Chrome
    // 124 rejected those loads with AbortError in our real Web audio check;
    // starting them in the next browser task preserves Sample playback. Limit
    // this to Godot's exported worklet filenames and preserve normal failures.
    const workletPrototype = window.Worklet?.prototype;
    const audioStartupMarker = Symbol.for("safekids.godotAudioStartup");
    if (workletPrototype && !workletPrototype[audioStartupMarker]) {
        const addModule = workletPrototype.addModule;
        workletPrototype.addModule = function (url, options) {
            if (!/(?:^|\/)[^/]*\.audio(?:\.position)?\.worklet\.js(?:[?#]|$)/.test(String(url))) {
                return addModule.call(this, url, options);
            }
            return new Promise(resolve => window.setTimeout(resolve, 0))
                .then(() => addModule.call(this, url, options));
        };
        workletPrototype[audioStartupMarker] = true;
    }

    let listener = null;
    let pending = false;
    let releases = 0;
    let generation = 0;
    let ownedFullscreen = false;
    let ownedLock = false;
    let diagnostic = "";
    let controls = null;
    let presentation = null;
    const pointerCancelListeners = new Set();

    // Godot 4.5.2 maps DOM touchcancel to an uncancelled touchend. Notify the
    // pointer adapter in capture phase, before the engine's canvas listener.
    function onPointerCancel() {
        pointerCancelListeners.forEach(callback => callback());
    }

    function snapshot(extra = {}) {
        const viewport = window.visualViewport;
        return {
            width: viewport ? viewport.width : window.innerWidth,
            height: viewport ? viewport.height : window.innerHeight,
            visible: document.visibilityState === "visible",
            focused: document.hasFocus(),
            fullscreen: !!document.fullscreenElement,
            orientation_locked: ownedLock,
            touch_tablet: navigator.maxTouchPoints > 0 && window.matchMedia("(pointer: coarse)").matches,
            busy: pending || releases > 0,
            diagnostic,
            ...extra,
        };
    }

    function report(extra) {
        if (listener) listener(JSON.stringify(snapshot(extra)));
    }

    function failure(api, error) {
        diagnostic = `${api}: ${error && error.message ? error.message : error}`;
    }

    async function releaseOwned() {
        if (ownedLock) {
            ownedLock = false;
            try { screen.orientation.unlock(); } catch (error) { failure("Orientation unlock", error); }
        }
        if (ownedFullscreen) {
            ownedFullscreen = false;
            if (document.fullscreenElement === document.documentElement) {
                try { await document.exitFullscreen(); } catch (error) { failure("Exit fullscreen", error); }
            }
        }
    }

    function requestPlay() {
        if (pending || releases > 0 || !listener) return;
        const token = ++generation;
        pending = true;
        diagnostic = "";
        const tablet = snapshot().touch_tablet;
        let fullscreenRequest;
        // Invoke before any await, callback, timer, or stable-viewport wait.
        try {
            if (tablet && !document.fullscreenElement) {
                if (!document.documentElement.requestFullscreen) throw new Error("Unavailable; rotate manually.");
                fullscreenRequest = document.documentElement.requestFullscreen();
            }
        } catch (error) {
            failure("Fullscreen", error);
        }
        report({gesture: true});
        (async () => {
            let fullscreenSucceeded = false;
            if (fullscreenRequest !== undefined) {
                try {
                    await fullscreenRequest;
                    ownedFullscreen = document.fullscreenElement === document.documentElement;
                    fullscreenSucceeded = ownedFullscreen;
                } catch (error) { failure("Fullscreen", error); }
            } else {
                // Never take ownership of a fullscreen entered by another host.
                fullscreenSucceeded = ownedFullscreen && !!document.fullscreenElement;
            }
            if (token !== generation) { await releaseOwned(); return; }
            if (tablet && fullscreenSucceeded && !ownedLock) {
                try {
                    if (!screen.orientation || !screen.orientation.lock) throw new Error("Unavailable; rotate manually.");
                    await screen.orientation.lock("landscape");
                    ownedLock = true;
                } catch (error) { failure("Landscape lock", error); }
            }
            if (token !== generation) { await releaseOwned(); return; }
        })().finally(() => { pending = false; report(); });
    }

    function createControls() {
        const style = document.createElement("style");
        style.textContent = `
            #display-controls { position: fixed; inset: 0; z-index: 2; pointer-events: none;
                font-family: Arial, sans-serif; color: #fff; }
            #display-controls.blocked { background: #17475e; display: flex; align-items: center;
                justify-content: center; flex-direction: column; gap: 24px; padding: 24px;
                box-sizing: border-box; text-align: center; pointer-events: auto; }
            #display-message { font-size: clamp(20px, 4vw, 32px); max-width: 30em; margin: 0; }
            #display-symbol { width: 120px; height: 88px; }
            #display-action { pointer-events: auto; color: white;
                border: 0; border-bottom: 5px solid #1f5c30; border-radius: 21px; background: #338247;
                font: inherit; font-size: 28px; min-width: 48px; min-height: 48px;
                touch-action: manipulation; cursor: pointer; }
            #display-action:focus-visible { outline: 3px solid #ffde7d; outline-offset: 3px; }
            #display-controls.blocked #display-action { width: 256px;
                max-width: 100%; height: 80px; }
            #display-controls:not(.blocked) { display: none; }
        `;
        document.head.appendChild(style);
        const root = document.createElement("div");
        root.id = "display-controls";
        root.innerHTML = `<svg id="display-symbol" viewBox="0 0 120 88" aria-hidden="true">
            <rect x="9" y="18" width="102" height="62" rx="8" fill="none" stroke="#fff8e7" stroke-width="4"/>
            <path d="M30 9 Q61 -6 91 9 M83 1 L92 9 L81 13" fill="none" stroke="#ffda7d" stroke-width="4"/>
            <circle cx="101" cy="49" r="3" fill="#fff8e7"/></svg>
            <p id="display-message" role="status"></p><button id="display-action" type="button">Play</button>`;
        document.body.appendChild(root);
        const action = root.querySelector("button");
        // Mirror only the blocked-view retry to the host's existing Play button.
        // Godot receives a GUI press/release inside this real gesture and resumes
        // its own AudioContext before invoking request_play. Never fake world input.
        action.addEventListener("click", () => {
            if (!presentation) return;
            const canvas = document.getElementById("canvas");
            const bounds = canvas.getBoundingClientRect();
            const [x, y, w, h] = presentation.rect;
            const options = {
                button: 0, bubbles: true, cancelable: true,
                clientX: bounds.left + (x + w / 2) * bounds.width / canvas.width,
                clientY: bounds.top + (y + h / 2) * bounds.height / canvas.height,
            };
            canvas.dispatchEvent(new MouseEvent("mousedown", {...options, buttons: 1}));
            // Godot focuses its canvas on mouse-down; preserve accessible retry focus.
            canvas.dispatchEvent(new MouseEvent("mouseup", {...options, buttons: 0}));
            action.focus({preventScroll: true});
        });
        controls = {root, action, style, message: root.querySelector("p")};
    }

    function present(json) {
        const wasBlocked = presentation && presentation.blocked;
        presentation = JSON.parse(json);
        if (!controls) createControls();
        controls.root.className = presentation.blocked ? "blocked" : "";
        controls.message.textContent = presentation.message;
        controls.action.textContent = presentation.label;
        if (presentation.blocked && !wasBlocked) {
            controls.action.focus({preventScroll: true});
        } else if (!presentation.blocked && wasBlocked) {
            document.getElementById("canvas").focus({preventScroll: true});
        }
    }

    function onDisplayEvent(event) {
        if (event.type === "fullscreenchange" && !document.fullscreenElement) {
            ownedFullscreen = false;
            if (ownedLock) {
                ownedLock = false;
                try { screen.orientation.unlock(); } catch (error) { failure("Orientation unlock", error); }
            }
        }
        report(event.type === "pagehide" ? {visible: false} : undefined);
    }
    const events = ["resize", "focus", "blur", "pageshow", "pagehide"];
    window.SafeKidsBrowserDisplay = {
        subscribe_pointer_cancel(callback) {
            pointerCancelListeners.add(callback);
            if (pointerCancelListeners.size === 1) document.addEventListener("touchcancel", onPointerCancel, true);
        },
        unsubscribe_pointer_cancel(callback) {
            pointerCancelListeners.delete(callback);
            if (!pointerCancelListeners.size) document.removeEventListener("touchcancel", onPointerCancel, true);
        },
        subscribe(callback) {
            listener = callback;
            events.forEach(name => window.addEventListener(name, onDisplayEvent));
            document.addEventListener("visibilitychange", onDisplayEvent);
            document.addEventListener("fullscreenchange", onDisplayEvent);
            window.visualViewport?.addEventListener("resize", onDisplayEvent);
            screen.orientation?.addEventListener("change", onDisplayEvent);
            report();
        },
        unsubscribe() {
            listener = null;
            events.forEach(name => window.removeEventListener(name, onDisplayEvent));
            document.removeEventListener("visibilitychange", onDisplayEvent);
            document.removeEventListener("fullscreenchange", onDisplayEvent);
            window.visualViewport?.removeEventListener("resize", onDisplayEvent);
            screen.orientation?.removeEventListener("change", onDisplayEvent);
            controls?.root.remove();
            controls?.style.remove();
            controls = null;
            presentation = null;
        },
        request_play: requestPlay,
        release() {
            ++generation;
            // Keep pending requests serialized until their cancellation cleanup
            // finishes; a subsequent user gesture can retry after settlement.
            ++releases;
            releaseOwned().finally(() => { --releases; report(); });
        },
        present,
    };
})();
