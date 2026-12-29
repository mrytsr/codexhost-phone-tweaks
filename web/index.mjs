/**
 * phone-tweaks — Web host injection entry (ESM).
 *
 * Phone usability adjustments for the CodexHost Web app, each with its own
 * settings switch:
 *
 *  - Drawer logo row: icon-only controls, no New Session row; the settings
 *    trigger moves into the logo row (matched by `aria-haspopup="dialog"`,
 *    which survives the 0.66 footer re-arrangement; the account and
 *    remote-access buttons stay in the footer).
 *  - Compact sidebar rows (~30% more rows visible on the phone drawer).
 *  - Session lists: overflow "Show more" taps are replayed so every loaded
 *    session renders (equivalent to no window limit). Desktop too.
 *  - Composer dock: the context-pressure pill is hidden.
 *  - Computer switcher: the remote-machine entry row in the drawer footer
 *    (penguin badge + host name + chevron) is hidden.
 *  - Account row: the drawer footer's bottom strip (account avatar +
 *    remote-access button) can be hidden entirely.
 *  - Long-press the conversation header title to open the current session's
 *    own sidebar context menu (the drawer is re-opened first if needed).
 *
 *  Every feature is mobile-only (mobile UA gate) except auto-expand, which
 *  is also active in desktop browsers (the sidebar renders the same
 *  overflow buttons there). Mobile browsers never get styles, DOM observers
 *  or gestures for anything else. No app code is patched.
 */

/** Base z-index for extension-owned fixed overlays (diagnostic HUD). */
const HUD_Z = 2147483000;

const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 10;
const DRAWER_OPEN_TIMEOUT_MS = 1500;

/** localStorage key + current version shown by the diagnostic HUD. */
const DEBUG_KEY = "__codexhostMobileBackDebug";
const EXT_VERSION = "2.4.0";

export function activate(api) {
  // Some desktop/touch-screen environments can report a non-hover primary
  // pointer, so the media query alone is not enough. Prefer Chromium's
  // explicit mobile flag and fall back to a mobile UA token.
  const isMobileDevice =
    navigator.userAgentData?.mobile === true ||
    /Android|iPhone|iPad|iPod|Mobile|Silk/i.test(navigator.userAgent);
  // Everything except auto-expand stays mobile-only; desktop browsers get
  // the session-list auto-expand alone.
  const mobile = isMobileDevice;

  const coarse = window.matchMedia("(pointer: coarse)");

  const vibrate = (ms) => {
    try {
      navigator.vibrate?.(ms);
    } catch {
      /* haptics are best-effort */
    }
  };

  /* --------------------------------------------------- session menu (title) */

  /* -------------------------------------------------------- diagnostic HUD */

  /** Debug ring buffer; rendered into a small on-screen overlay when enabled
   *  (toggled by triple-tapping a conversation-header title, remembered in
   *  localStorage — survives reloads, so the flag is easy to turn off again). */
  const debugLines = [];
  let debugEl = null;

  function debugOn() {
    try {
      return window.localStorage.getItem(DEBUG_KEY) === "1";
    } catch {
      return false;
    }
  }

  function debugLog(message) {
    debugLines.push(`${new Date().toISOString().slice(11, 23)} ${message}`);
    if (debugLines.length > 9) debugLines.shift();
    if (debugEl !== null) renderDebug();
  }

  function renderDebug() {
    if (debugEl === null) return;
    const body = debugEl.firstElementChild;
    if (body instanceof HTMLElement) body.textContent = debugLines.join("\n") || "(no events yet)";
  }

  function showDebug(on) {
    if (on && debugEl === null) {
      const root = document.createElement("div");
      Object.assign(root.style, {
        position: "fixed",
        left: "8px",
        top: "8px",
        zIndex: String(HUD_Z + 100),
        maxWidth: "88vw",
        fontFamily: "monospace",
        fontSize: "10px",
        lineHeight: "1.35",
      });
      const body = document.createElement("pre");
      Object.assign(body.style, {
        margin: "0",
        padding: "6px 8px",
        background: "rgba(12,12,14,0.86)",
        color: "#9fe8a9",
        borderRadius: "8px",
        whiteSpace: "pre-wrap",
        wordBreak: "break-all",
      });
      const close = document.createElement("button");
      close.type = "button";
      close.textContent = "✕ 关闭调试";
      Object.assign(close.style, {
        marginTop: "4px",
        font: "inherit",
        padding: "4px 8px",
        borderRadius: "6px",
        border: "none",
        background: "rgba(12,12,14,0.86)",
        color: "#eee",
      });
      close.addEventListener("click", () => {
        try {
          window.localStorage.setItem(DEBUG_KEY, "0");
        } catch {
          /* ignore */
        }
        showDebug(false);
      });
      root.append(body, close);
      debugEl = root;
      document.body.append(root);
      renderDebug();
    } else if (!on && debugEl !== null) {
      debugEl.remove();
      debugEl = null;
    }
  }

  /* --------------------------------------------- header title long-press */

  /** The sidebar row of the session the user is currently viewing. */
  function findSessionRow() {
    return (
      [...document.querySelectorAll('[data-row-key^="session:"]')].find(
        (row) => row.getAttribute("aria-selected") === "true",
      ) ?? null
    );
  }

  /** Reopen the phone drawer; no-op when it is already open. The drawer
   *  toggle is the shell-leading seat's sidebar button (deployed CSS modules
   *  keep the source name, e.g. `_IdIFq_sidebarButton`); the seat may hold
   *  other buttons (a phone-hidden new-session button), so match the class
   *  first and fall back to the first visible button. */
  function openPhoneDrawer() {
    if (document.querySelector("[data-phone-drawer][data-open]")) return true;
    const leading = document.querySelector("[data-shell-leading]");
    const buttons = leading
      ? [...leading.querySelectorAll("button")].filter(isOnScreen)
      : [];
    const button =
      buttons.find((b) => b.className.includes("sidebarButton")) ?? buttons[0] ?? null;
    if (!(button instanceof HTMLElement)) return false;
    button.click();
    return true;
  }

  function waitForDrawerOpen(timeoutMs) {
    return new Promise((resolve) => {
      const started = performance.now();
      (function poll() {
        if (document.querySelector("[data-phone-drawer][data-open]")) return resolve(true);
        if (performance.now() - started > timeoutMs) return resolve(false);
        requestAnimationFrame(poll);
      })();
    });
  }

  /**
   * Open the current session's sidebar context menu from a title long-press
   * (confirmation card title or conversation header title). The app's session
   * rows listen for `contextmenu` (long-press on the row) and render their
   * menu as a phone drawer sub-view — which is only visible while the drawer
   * is open, so the drawer is reopened first. An open confirmation card is
   * dismissed: the menu takes over the interaction, and back reopens the card
   * afterwards if the conversation is visible again.
   * @param origin - viewport point the menu gesture started at (unused by the
   *   phone drawer view, kept for the floating-menu fallback).
   * @returns false when the menu cannot be opened (no row / no drawer
   *   affordance), so the caller can give haptic feedback.
   */
  function openSessionMenu(origin) {
    const row = findSessionRow();
    if (!(row instanceof HTMLElement)) {
      debugLog("menu: no selected session row");
      return false;
    }
    debugLog(`menu: row ${row.getAttribute("data-row-key")?.slice(0, 28)}`);
    const dispatch = () => {
      row.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: origin.x,
          clientY: origin.y,
        }),
      );
    };
    if (document.querySelector("[data-phone-drawer][data-open]")) {
      debugLog("menu: drawer already open");
      dispatch();
      return true;
    }
    if (!openPhoneDrawer()) {
      debugLog("menu: no drawer affordance");
      return false;
    }
    void waitForDrawerOpen(DRAWER_OPEN_TIMEOUT_MS).then((opened) => {
      debugLog(opened ? "menu: drawer opened" : "menu: drawer open timeout");
      if (opened) dispatch();
      else vibrate(80);
    });
    return true;
  }

  /* --------------------------------------------- header title long-press */

  /**
   * Whether a press on `target` lands on the conversation header's title area:
   * the header minus every interactive control (leading button, chevron
   * navigation, edit and panel toggles in the corner). Any non-interactive
   * spot between them — title text, crumbs, the empty pill center — counts,
   * so no class-name knowledge is needed (deployed CSS modules rename
   * classes, e.g. `ncnpZW_titleRow`).
   */
  function headerPressTarget(target) {
    if (!(target instanceof Element)) return null;
    const header = target.closest("[data-conversation-header]");
    if (!header) return null;
    if (target.closest("button, a, input, textarea, select, [role='button']")) return null;
    if (
      target.closest(
        "[data-conversation-header-leading], [data-conversation-header-corner]",
      )
    ) {
      return null;
    }
    return header;
  }

  function wireHeaderLongPress(signal) {
    // Keep the title from starting a text selection, the platform's
    // long-press callout, or a scroll-gesture pointer cancel — the press is
    // ours to interpret.
    const style = document.createElement("style");
    style.textContent =
      "@media (pointer: coarse){[data-conversation-header] [class*=\"titleRow\"]" +
      "{user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;touch-action:none}}";
    document.head.append(style);
    signal.addEventListener("abort", () => style.remove());

    if (debugOn()) showDebug(true);
    debugLog(`v${EXT_VERSION} loaded`);

    let pressTimer = 0;
    let pressX = 0;
    let pressY = 0;
    // The press that ends a fired long-press synthesizes a click, which would
    // open the header's own navigation menu; swallow exactly that one.
    let suppressClick = false;
    const cancelPress = () => {
      if (pressTimer !== 0) {
        window.clearTimeout(pressTimer);
        pressTimer = 0;
      }
    };

    document.addEventListener(
      "pointerdown",
      (event) => {
        suppressClick = false;
        if (!coarse.matches || !event.isPrimary) return;
        const hit = headerPressTarget(event.target);
        if (!hit) {
          if (event.target instanceof Element && event.target.closest("[data-conversation-header]")) {
            debugLog("press: interactive corner/leading");
          }
          return;
        }
        debugLog(`press @${Math.round(event.clientX)},${Math.round(event.clientY)}`);
        pressX = event.clientX;
        pressY = event.clientY;
        cancelPress();
        pressTimer = window.setTimeout(() => {
          pressTimer = 0;
          suppressClick = true;
          debugLog("long-press fired");
          vibrate(15);
          if (!openSessionMenu({ x: pressX, y: pressY })) {
            debugLog("menu failed");
            vibrate(80);
          }
        }, LONG_PRESS_MS);
      },
      true,
    );
    document.addEventListener(
      "pointermove",
      (event) => {
        if (pressTimer === 0) return;
        if (Math.hypot(event.clientX - pressX, event.clientY - pressY) > LONG_PRESS_SLOP_PX) {
          cancelPress();
        }
      },
      true,
    );
    for (const type of ["pointerup", "pointercancel"])
      document.addEventListener(
        type,
        (event) => {
          if (pressTimer !== 0 && event.target instanceof Element && event.target.closest("[data-conversation-header]")) {
            debugLog(`press ${type === "pointerup" ? "released" : "cancelled"}`);
          }
          cancelPress();
        },
        true,
      );
    document.addEventListener(
      "contextmenu",
      (event) => {
        if (headerPressTarget(event.target)) event.preventDefault();
      },
      true,
    );
    document.addEventListener(
      "click",
      (event) => {
        if (!suppressClick) return;
        // Swallow only the browser's click derived from the title press. The
        // drawer toggle's programmatic click() (dispatched synchronously by
        // openSessionMenu while suppressClick is still armed) targets a
        // button and must pass through, or the drawer never opens.
        if (!headerPressTarget(event.target)) return;
        suppressClick = false;
        event.stopPropagation();
        event.preventDefault();
      },
      true,
    );
    // Triple-tap on the title toggles the diagnostic HUD (debugOn/showDebug
    // above); the click swallowed after a fired long-press must not count.
    let tapCount = 0;
    let tapResetTimer = 0;
    document.addEventListener(
      "click",
      (event) => {
        if (suppressClick) return;
        if (!headerPressTarget(event.target)) return;
        tapCount += 1;
        window.clearTimeout(tapResetTimer);
        if (tapCount >= 3) {
          tapCount = 0;
          const on = !debugOn();
          try {
            window.localStorage.setItem(DEBUG_KEY, on ? "1" : "0");
          } catch {
            /* ignore */
          }
          showDebug(on);
          debugLog(on ? "HUD on" : "HUD off");
          vibrate(30);
          return;
        }
        tapResetTimer = window.setTimeout(() => (tapCount = 0), 800);
      },
      true,
    );
    signal.addEventListener("abort", () => window.clearTimeout(tapResetTimer));
    signal.addEventListener("abort", cancelPress);
  }




  /* ------------------------------------------- full-width composer card */

  /**
   * Phone: stretch the composer card edge-to-edge. The side gutters come
   * from container paddings that vary across builds, so they are measured
   * at runtime (card rect vs viewport) and cancelled with negative margins
   * — no class-name or hardcoded-offset coupling. A MutationObserver +
   * resize listener re-calibrates while enabled.
   */
  let composerBleedState = null; // { observer, resize, style }

  // The deployed card CSS sets its 10px radius with !important, which beats
  // inline styles — inject a same-importance rule later in the head instead
  // (doubled attribute selector wins specificity), including the card's
  // inner row corners, so the full-bleed card reads as a true edge-to-edge
  // bar.
  const COMPOSER_BLEED_CSS = `
@media (pointer: coarse) {
  html [data-composer-card][data-composer-card],
  html[data-cx-ext-github-primer-themes-gh-active] [data-composer-card][data-composer-card] {
    border-radius: 0 !important;
  }
  html [data-composer-card][data-composer-card] > *,
  html[data-cx-ext-github-primer-themes-gh-active] [data-composer-card][data-composer-card] > * {
    border-radius: 0 !important;
  }
}`;

  function recalibrateComposerCard() {
    const card = document.querySelector("[data-composer-card]");
    if (!(card instanceof HTMLElement)) return;
    const rect = card.getBoundingClientRect();
    if (rect.width < 40) return; // hidden / transitioning
    const left = rect.left;
    const right = window.innerWidth - rect.right;
    if (left <= 1 && right <= 1) return; // already full-bleed
    card.style.setProperty("margin-left", `${-left}px`);
    card.style.setProperty("margin-right", `${-right}px`);
    card.style.setProperty("width", `calc(100% + ${Math.round(left + right)}px)`);
    card.style.setProperty("max-width", "none");
  }

  function clearComposerCardStyles() {
    for (const card of document.querySelectorAll("[data-composer-card]")) {
      for (const prop of ["margin-left", "margin-right", "width", "max-width"]) {
        card.style.removeProperty(prop);
      }
    }
  }

  function applyComposerFullBleed(on) {
    if (on && composerBleedState === null) {
      const style = document.createElement("style");
      style.dataset.mobileBackComposerBleed = "";
      style.textContent = COMPOSER_BLEED_CSS;
      document.head.append(style);
      let queued = false;
      const observer = new MutationObserver(() => {
        if (queued) return;
        queued = true;
        const activeState = composerBleedState;
        requestAnimationFrame(() => {
          queued = false;
          if (composerBleedState !== activeState) return;
          recalibrateComposerCard();
        });
      });
      observer.observe(document.body, { childList: true, subtree: true });
      const onResize = () => recalibrateComposerCard();
      window.addEventListener("resize", onResize);
      composerBleedState = { observer, resize: onResize, style };
      recalibrateComposerCard();
      debugLog("composer full-bleed on");
    } else if (!on && composerBleedState !== null) {
      composerBleedState.observer.disconnect();
      window.removeEventListener("resize", composerBleedState.resize);
      composerBleedState.style.remove();
      composerBleedState = null;
      clearComposerCardStyles();
      debugLog("composer full-bleed off");
    }
  }

  /* ------------------------------------------- hide context-usage pill */


  /**
   * The composer dock (bottom bar above the input) shows a circular
   * context-pressure pill (progress ring + percent). Pure CSS removal —
   * the ring trigger carries a percent in its aria-label and is the only
   * dialog trigger with an SVG ring inside the dock, so the structural
   * selector stays stable across CSS-module hash renames.
   */
  let contextPillStyle = null;

  const CONTEXT_PILL_CSS =
    '[data-composer-dock] button[aria-haspopup="dialog"][aria-label*="%"]:has(svg circle)' +
    "{ display: none !important; }";

  function applyHideContextPill(on) {
    if (on && contextPillStyle === null) {
      const style = document.createElement("style");
      style.dataset.mobileBackContextPill = "";
      style.textContent = CONTEXT_PILL_CSS;
      document.head.append(style);
      contextPillStyle = style;
    } else if (!on && contextPillStyle !== null) {
      contextPillStyle.remove();
      contextPillStyle = null;
    }
  }

  /* ------------------------------------------- hide computer switcher */

  /**
   * The drawer footer shows the computer-switcher trigger (penguin avatar
   * badge + host name + up/down chevron; 0.66's `data-computer-switcher-
   * trigger`). Pure CSS removal of the trigger and its wrapper chain, so
   * the footer row collapses instead of leaving an empty strip.
   */
  let switcherStyle = null;

  const SWITCHER_CSS = `
[data-phone-drawer] button[data-computer-switcher-trigger] {
  display: none !important;
}
[data-phone-drawer] [class*="menuAnchor"]:has(> button[data-computer-switcher-trigger]),
[data-phone-drawer] [data-slot="sidebar.footer.action"] > div:has(> [class*="menuAnchor"] > button[data-computer-switcher-trigger]) {
  display: none !important;
}`;

  function applyHideComputerSwitcher(on) {
    if (on && switcherStyle === null) {
      const style = document.createElement("style");
      style.dataset.mobileBackHideSwitcher = "";
      style.textContent = SWITCHER_CSS;
      document.head.append(style);
      switcherStyle = style;
    } else if (!on && switcherStyle !== null) {
      switcherStyle.remove();
      switcherStyle = null;
    }
  }

  /* --------------------------------------------- hide footer account row */

  /**
   * The drawer footer's bottom strip (footArea) holds the footer actions
   * (computer switcher) and the settingsArea (account avatar, remote-access
   * and settings buttons). Hiding the whole strip removes the account row;
   * the settings trigger lives in the logo row when logoControls is on, so
   * nothing needed is lost.
   */
  let accountRowStyle = null;

  const ACCOUNT_ROW_CSS = `
[data-phone-drawer] [class*="footArea"] {
  display: none !important;
}`;

  function applyHideAccountRow(on) {
    if (on && accountRowStyle === null) {
      const style = document.createElement("style");
      style.dataset.mobileBackHideAccountRow = "";
      style.textContent = ACCOUNT_ROW_CSS;
      document.head.append(style);
      accountRowStyle = style;
    } else if (!on && accountRowStyle !== null) {
      accountRowStyle.remove();
      accountRowStyle = null;
    }
  }

  /* -------------------------------------------- auto-expand list windows */


  /**
   * The drawer windowes every group/parent to its first 5 children and
   * folds the rest into an overflow button ("展开显示"). The window size is
   * React-internal state a DOM extension cannot change, so instead every
   * overflow button is tapped programmatically until none remain — every
   * loaded session renders (equivalent to no limit). Collapsed sections
   * (aria-expanded="true") are never touched. Scoped to the phone drawer on
   * phones; on desktop there is no phone drawer, so the whole document is
   * searched instead — the sidebar renders the same overflow buttons.
   */
  let expandState = null; // { observer }

  const expandCooldown = new WeakMap(); // button -> last click timestamp

  function expandTick() {
    // Phone drawer first; on desktop there is no phone drawer, so fall back
    // to the document (the sidebar renders the same overflow buttons).
    const drawer = document.querySelector("[data-phone-drawer]");
    const scope = drawer ?? document;
    // The overflow button stays mounted after a tap (it widens the window by
    // one step and relabels "Show n more") until everything is revealed, when
    // it turns into the collapse control. So tapping is continuous, rate-
    // limited per button; only expand taps are targeted (aria-expanded
    // becomes "true" once it turns into the collapse control).
    const now = performance.now();
    let clicks = 0;
    for (const button of scope.querySelectorAll('button[class*="sessionOverflowButton"]')) {
      if (clicks >= 3) break;
      if (button.getAttribute("aria-expanded") === "true") continue; // collapse control
      if (button.disabled) continue;
      if (now - (expandCooldown.get(button) ?? 0) < 400) continue;
      expandCooldown.set(button, now);
      button.click();
      clicks += 1;
    }
  }

  /* ------------------------------------------------- compact sidebar rows

   Dense drawer list: ~30% more rows visible on the phone. Everything rides
   the app's own density hooks instead of fighting hashed class names:

   - `--dsh-thread-row-height` is the app's row-height custom property (the
     thread-tree geometry — icon centering, guide lines — derives from it),
     declared on the branch wrapper. Session/recent rows follow it.
   - Workspace rows (`height: 34px`) and section headings (`min-height: 44px`
     on phone) are plain fixed heights; overridden directly.
   - The phone drawer forces 44px touch-target icon buttons inside rows; they
     are resized to ride the (smaller) row height so hidden hover actions
     stop inflating rows.

   Selector stability: `[data-phone-drawer]`, `[data-thread-branch]` and
   `[data-row-key^=…]` are runtime attributes (not hashed), matching the
   deployed build (verified against v0.41.0). Scoped to the phone drawer, so
   desktop is never touched.

   Height math vs. the 44px baseline: sessions/recent 44→33px, workspaces
   44→26px, section headings 44→26px, text 14px/20px→11.5px/15px — measured
   +42% visible rows in the phone-sized headless run (target was +30%). */

  let compactStyle = null;

  const COMPACT_CSS = `
[data-phone-drawer] [data-thread-branch] { --dsh-thread-row-height: 33px !important; }
[data-phone-drawer] [data-row-key] {
  min-height: 0 !important;
  height: auto !important;
  font-size: 11.5px !important;
  line-height: 15px !important;
}
[data-phone-drawer] [data-row-key] [class*="iconButton"] {
  height: 33px !important;
  width: 33px !important;
  min-height: 33px !important;
  min-width: 33px !important;
}
[data-phone-drawer] [data-row-key^="workspace:"] { height: 26px !important; }
[data-phone-drawer] [data-row-key^="section:"] { height: 26px !important; }
[data-phone-drawer] [data-row-key^="section:"] span {
  font-size: 10.5px !important;
  line-height: 14px !important;
}
[data-phone-drawer] [data-row-key^="section:"] button {
  height: 26px !important;
  width: 26px !important;
  min-height: 26px !important;
  min-width: 26px !important;
}`;

  function applyCompactSidebar(on) {
    if (on && compactStyle === null) {
      compactStyle = document.createElement("style");
      compactStyle.dataset.mobileBackCompactSidebar = "";
      compactStyle.textContent = COMPACT_CSS;
      document.head.append(compactStyle);
      debugLog("compact sidebar on");
    } else if (!on && compactStyle !== null) {
      compactStyle.remove();
      compactStyle = null;
      debugLog("compact sidebar off");
    }
  }

  function applyAutoExpand(on) {
    if (on && expandState === null) {
      let queued = false;
      const observer = new MutationObserver(() => {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => {
          queued = false;
          expandTick();
        });
      });
      observer.observe(document.body, { childList: true, subtree: true });
      expandState = { observer };
      expandTick();
      debugLog("auto-expand on");
    } else if (!on && expandState !== null) {
      expandState.observer.disconnect();
      expandState = null;
      debugLog("auto-expand off");
    }
  }

  /* ------------------------------------------------ logo-row icon controls */


  /**
   * Phone-drawer counterpart of core PR #1957: the global controls (panel
   * expand, settings, drawer toggle) ride the logo row as icon-only buttons;
   * the new-session button is dropped entirely and the settings trigger shows
   * a bare gear icon. The dedicated New Session row and the bottom settings
   * row are skipped.
   *
   * Implemented as DOM surgery over the app's own controls — the existing
   * React buttons (panels chevron, settings trigger) are *moved* into a
   * container inserted before the drawer toggle, so every handler stays
   * alive. A MutationObserver re-applies the arrangement
   * after app re-renders. Scoped to `[data-phone-drawer]`, so desktop is
   * never touched. When the core PR ships, this detects its `.logoActions`
   * work and stands down.
   */
  let logoState = null; // { observer, style, container }

  function findDrawerLogoRow() {
    const drawer = document.querySelector("[data-phone-drawer]");
    if (!drawer) return null;
    return drawer.querySelector('[class*="logoRow"]');
  }

  function buildLogoControlsStyle() {
    const style = document.createElement("style");
    style.dataset.mobileBackLogoControls = "";
    style.textContent = `
[data-phone-drawer] [class*="newSessionRow"],
[data-phone-drawer] [class*="logoNewSession"] { display: none !important; }
/* The settings trigger rides the logo row, so hide it in the footer. Since
   0.66 the footer settingsArea also holds the account and remote-access
   buttons — hide only the trigger button itself (the one with
   aria-haspopup="dialog"; older builds used a 'trigger' class), never the
   whole area. */
[data-phone-drawer] [class*="settingsArea"] button[aria-haspopup="dialog"],
[data-phone-drawer] [class*="settingsArea"] button[class*="trigger"] {
  display: none !important;
}
/* Trim the core-rendered logo row (#1957): the settings trigger shows a
   bare gear icon (deployed builds still render a "设置" text label next to
   it). */
[data-phone-drawer] [class*="logoSettings"] span[class*="label"] {
  display: none !important;
}
[data-phone-drawer] [class*="logoActions"] button[class*="trigger"] > span {
  max-width: 0;
  overflow: hidden;
}
[data-phone-drawer] .mb-logo-actions {
  flex: none;
  display: flex;
  align-items: center;
  gap: 2px;
  margin-left: auto;
}
[data-phone-drawer] .mb-logo-actions button {
  flex: none;
  width: 36px;
  height: 36px;
  min-width: 36px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 !important;
  border: none !important;
  border-radius: 8px;
  background: transparent !important;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
  box-shadow: none !important;
}
[data-phone-drawer] .mb-logo-actions button:hover {
  background: var(--dsw-alias-interactive-bg-hover) !important;
  color: var(--dsw-alias-label-primary);
}
[data-phone-drawer] .mb-logo-actions span[class*="label"],
[data-phone-drawer] .mb-logo-actions [class*="newSessionShortcut"] {
  display: none !important;
}
@media (hover: none), (pointer: coarse) {
  [data-phone-drawer] .mb-logo-actions button {
    width: 44px;
    height: 44px;
    min-width: 44px;
  }
  [data-phone-drawer] [class*="logoRow"] [class*="iconButton"] {
    width: 44px;
    height: 44px;
  }
}`;
    return style;
  }

  /** Move `node` into `container`, remembering its original position for
   *  teardown. Idempotent for already-moved nodes. */
  function adoptLogoNode(container, node) {
    if (!(node instanceof HTMLElement) || node.parentElement === container) return;
    const record = logoState?.adopted.get(node) ?? { parent: node.parentElement, before: node.nextSibling };
    logoState?.adopted.set(node, record);
    container.append(node);
  }

  function applyLogoControls() {
    if (logoState !== null) return;
    // Core already ships this layout (#1957 merged): stand down.
    const row = findDrawerLogoRow();
    if (row?.querySelector('[class*="logoActions"]')) return;

    const container = document.createElement("div");
    container.className = "mb-logo-actions";
    const state = { observer: null, style: null, container, adopted: new Map() };
    logoState = state;

    const style = buildLogoControlsStyle();
    state.style = style;
    document.head.append(style);

    const reapply = () => {
      // Scheduled after app mutations; tolerate wholesale re-renders and a
      // drawer that mounts later than activation.
      if (logoState !== state) return;
      const currentRow = findDrawerLogoRow();
      if (!currentRow) return;
      if (currentRow.querySelector('[class*="logoActions"]:not(.mb-logo-actions)')) {
        teardownLogoControls(); // the core layout took over
        return;
      }
      fillLogoControls(currentRow);
    };
    let reapplyQueued = false;
    state.observer = new MutationObserver(() => {
      if (reapplyQueued) return;
      reapplyQueued = true;
      requestAnimationFrame(() => {
        reapplyQueued = false;
        reapply();
      });
    });
    state.observer.observe(document.body, { childList: true, subtree: true });

    if (row) fillLogoControls(row);
    debugLog("logo controls applied");
  }

  function fillLogoControls(row) {
    const state = logoState;
    if (state === null) return;
    const drawer = row.closest("[data-phone-drawer]");
    if (!drawer) return;
    const toggle = row.querySelector('[class*="iconButton"]');
    if (!toggle) return;
    const container = state.container;

    const newSessionRow = drawer.querySelector('[class*="newSessionRow"]');
    const chevron =
      newSessionRow?.querySelector('button[class*="panelToggleBtn"]') ?? null;
    const settingsArea = drawer.querySelector('[class*="settingsArea"]');
    // Match the settings trigger structurally: since 0.66 the footer's
    // settingsArea holds the account button, a remote-access button and the
    // settings trigger, and none of them keep the old `trigger` class — the
    // settings trigger is the only one with aria-haspopup="dialog". Keep the
    // class-based match as a fallback for older builds.
    const settings =
      settingsArea?.querySelector('button[aria-haspopup="dialog"]') ??
      settingsArea?.querySelector('button[class*="trigger"]') ?? null;
    // Reset only when a *recognized* source control is missing from the
    // container. When React's render is mid-flight (a control momentarily
    // absent), keep the current arrangement instead of flushing it — the
    // next mutation pass picks the freshly rendered node up.
    let stale = false;
    for (const src of [chevron, settings]) {
      if (src && !state.container.contains(src)) {
        stale = true;
        break;
      }
    }
    if (stale) {
      state.adopted.clear();
      state.container.replaceChildren();
      for (const node of [chevron, settings]) {
        if (node) adoptLogoNode(state.container, node);
      }
    }
    row.insertBefore(state.container, toggle);
  }

  function teardownLogoControls() {
    const state = logoState;
    if (state === null) return;
    logoState = null;
    state.observer?.disconnect();
    state.style?.remove();
    // Return every adopted React control to where it came from.
    for (const [node, record] of state.adopted) {
      if (record.parent && record.parent.isConnected) {
        record.parent.insertBefore(node, record.before);
      }
    }
    state.container.remove();
    debugLog("logo controls removed");
  }

  /* ----------------------------------------------------------- wiring */

  let logoOn = true;

  const applySettings = (values) => {
    if (!values || typeof values !== "object") return;
    if (!mobile) {
      // Desktop: only the session-list auto-expand is active.
      applyAutoExpand(values.autoExpand === true);
      return;
    }
    const nextLogo = values.logoControls !== false;
    applyCompactSidebar(values.compactSidebar !== false);
    applyAutoExpand(values.autoExpand === true);
    applyHideContextPill(values.hideContextPill !== false);
    applyComposerFullBleed(values.composerFullBleed !== false);
    applyHideComputerSwitcher(values.hideComputerSwitcher !== false);
    applyHideAccountRow(values.hideAccountRow !== false);
    if (nextLogo !== logoOn) {
      logoOn = nextLogo;
      if (logoOn) applyLogoControls();
      else teardownLogoControls();
    }
    debugLog(`settings logo:${logoOn ? "on" : "off"}`);
  };

  if (mobile) {
    applyLogoControls();
    applyHideContextPill(true);
    applyComposerFullBleed(true);
    applyHideComputerSwitcher(true);
    applyHideAccountRow(true);
    wireHeaderLongPress(api.signal);
  } else {
    debugLog(`v${EXT_VERSION} desktop (auto-expand only)`);
  }

  // Settings are best-effort: never block activation on them. The declared
  // schema defaults are treated as "on" until a read (or a change event)
  // says otherwise.
  void Promise.race([
    api.storage?.get?.() ?? Promise.resolve({}),
    new Promise((resolve) => window.setTimeout(() => resolve(null), 1500)),
  ]).then((values) => {
    if (values === null) {
      debugLog("settings read timed out (defaults kept)");
      return;
    }
    applySettings(values);
  });
  api.storage?.onChange?.(applySettings);

  api.signal.addEventListener("abort", () => {
    teardownLogoControls();
    applyCompactSidebar(false);
    applyAutoExpand(false);
    applyHideContextPill(false);
    applyComposerFullBleed(false);
    applyHideComputerSwitcher(false);
    applyHideAccountRow(false);
  });
}
