/**
 * mobile-back — Web host injection entry (ESM).
 *
 * Redefines the phone back key (Android hardware / gesture back → `popstate`)
 * inside the CodexHost Web app:
 *
 *  1. A menu popup is open → close the menu.
 *  2. Any modal dialog (settings sheet, lightbox, drawer sub-view…) → close
 *     it first.
 *  3. The right sidebar (terminal / files / browser / 开始 guide…) is visible
 *     → back acts like its minimize (collapse) button.
 *  4. A fullscreen page pushed into the main region (导入会话…) → back acts
 *     like its collapse button in the page header.
 *  5. The phone sidebar drawer is open → back collapses the drawer.
 *  6. Conversation window fully visible → back opens a "leave?" confirmation
 *     card instead of exiting the app.
 *
 *  The confirmation card's title also accepts a long-press: it opens the
 *  current session's own sidebar context menu (the same menu a long-press on
 *  the session row shows). Because the phone session menu renders as a drawer
 *  sub-view, the drawer is reopened first and the confirmation card is
 *  dismissed — the menu replaces it.
 *
 * Technique (no app code patched):
 *  - A `history.pushState` guard entry keeps a sentinel on top of the
 *    session history. The hardware back pops it → `popstate` fires → we
 *    decide what "back" means (close a layer / show confirm) and push the
 *    guard right back, so the browser can never silently leave the app.
 *  - Layer closing reuses the app's own modal-layer contract: topmost
 *    `[role="dialog"][aria-modal]` / menu layers all close on a synthetic
 *    `Escape` keydown (see `useModalLayer`), the phone right sidebar is
 *    detected via the app frame's `data-phone` / `data-rightbar-collapsed`
 *    attributes and collapsed through its own `[data-sidebar-right-toggle]`
 *    button, and the phone drawer falls back to its backdrop button.
 *  - Engagement is gated to coarse-pointer (touch) devices; desktop
 *    browsers keep the native back behavior.
 */

const GUARD_KEY = "__codexhostMobileBackGuard__";
const DIALOG_STICKY_Z = 2147483000;

const LONG_PRESS_MS = 500;
const LONG_PRESS_SLOP_PX = 10;
const DRAWER_OPEN_TIMEOUT_MS = 1500;

/** localStorage key + current version shown by the diagnostic HUD. */
const DEBUG_KEY = "__codexhostMobileBackDebug";
const EXT_VERSION = "1.10.1";

const TEXT = {
  zh: {
    title: "离开会话？",
    body: "你即将返回上一页面，当前会话仅做后台保留，未发送的内容不会被保存。",
    hint: "长按标题可打开当前会话的菜单",
    stay: "留在此页",
    leave: "离开",
  },
  en: {
    title: "Leave the session?",
    body: "You are about to go back to the previous page. The session stays in the background; unsent drafts are not saved.",
    hint: "Long-press the title for this session's menu",
    stay: "Stay here",
    leave: "Leave",
  },
};

export function activate(api) {
  const coarse = window.matchMedia("(pointer: coarse)");
  const texts = TEXT[(navigator.language || "en").toLowerCase().startsWith("zh") ? "zh" : "en"];

  let leaving = false;
  let dialog = null;
  let dialogCard = null;

  const vibrate = (ms) => {
    try {
      navigator.vibrate?.(ms);
    } catch {
      /* haptics are best-effort */
    }
  };

  /* ---------------------------------------------------------- history guard */

  function pushGuard() {
    try {
      window.history.pushState({ [GUARD_KEY]: true }, "");
    } catch {
      /* ignore — guard is best-effort */
    }
  }

  /* ------------------------------------------------------ overlay detection */

  function isOnScreen(element) {
    if (!(element instanceof Element) || !element.isConnected) return false;
    if (element.closest("[hidden],[inert]") !== null) return false;
    const rect = element.getBoundingClientRect();
    return (
      rect.width > 1 &&
      rect.height > 1 &&
      rect.right > 0 &&
      rect.bottom > 0 &&
      rect.left < window.innerWidth &&
      rect.top < window.innerHeight
    );
  }

  /**
   * Close exactly one foreground layer. Returns true when a layer was found
   * (and a close action was triggered); false means "conversation visible".
   */
  function closeTopOverlay() {
    // 1) Menu popups (transient, always owned first).
    const menus = [...document.querySelectorAll('[role="menu"], [data-menu-popup]')].filter(
      isOnScreen,
    );
    if (menus.length > 0) {
      dispatchEscape(menus[menus.length - 1]);
      return true;
    }

    // 2) Modal layers (settings sheet, lightbox, drawer sub-view…). These sit
    //    in front of everything, so they own the back key first. The app
    //    registers every one of them in `useModalLayer`, whose document-level
    //    keydown listener closes the top registered layer on Escape. DOM
    //    order of matching elements matches foreground order (portals append
    //    last), mirroring the app's own closeTopModal().
    const modals = [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].filter(
      isOnScreen,
    );
    if (modals.length > 0) {
      dispatchEscape(modals[modals.length - 1]);
      return true;
    }

    // 3) Right sidebar visible (terminal / files / browser / guide / 开始…):
    //    detected by the panel element itself being on screen — do NOT rely
    //    on the frame's `data-rightbar-collapsed`, which is unreliable for the
    //    phone's viewport-derived fullscreen mode. Back acts like the panel
    //    chrome's minimize button (`data-sidebar-right-toggle`).
    const panel = [...document.querySelectorAll("[data-sidebar-right-panel]")].find(isOnScreen);
    if (panel) {
      const toggles = [...document.querySelectorAll("[data-sidebar-right-toggle]")];
      const toggle =
        toggles.filter((t) => panel.contains(t)).find(isOnScreen) ??
        toggles.find(isOnScreen) ??
        [...panel.querySelectorAll("button")].find(isOnScreen);
      if (toggle instanceof HTMLElement) {
        toggle.click();
        return true;
      }
    }

    // 4) A fullscreen page pushed into the main region (导入会话 / 插件中心 /
    //    角色库 / 脚本运行器…). On phone the active main-panel page replaces
    //    the conversation workspace inside `[data-slot="main"]` — the
    //    conversation renders as `[data-split-workspace]`, every panel page
    //    mounts its own root instead. The page's 收起 affordance is the shell
    //    leading control (top-left Ⅱ button) — reopen the drawer.
    const main = document.querySelector('[data-slot="main"]');
    if (main) {
      const pageRoot = [...main.children].find(
        (child) =>
          isOnScreen(child) &&
          !child.hasAttribute("data-split-workspace") &&
          child.querySelector('[data-split-workspace]') === null,
      );
      if (pageRoot) {
        const leading = document.querySelector("[data-shell-leading]");
        const collapse = leading
          ? [...leading.querySelectorAll("button")].find(isOnScreen)
          : [...pageRoot.querySelectorAll("button")].find(isOnScreen);
        if (collapse instanceof HTMLElement) {
          collapse.click();
          return true;
        }
      }
    }

    // 5) Phone sidebar drawer open (navigation column) → collapse it via its
    //    backdrop (the button right before the drawer in the frame).
    const drawer = document.querySelector("[data-phone-drawer][data-open]");
    if (drawer) {
      const backdrop = drawer.previousElementSibling;
      if (backdrop instanceof HTMLElement && backdrop.tagName === "BUTTON") {
        backdrop.click();
        return true;
      }
    }

    return false;
  }

  function dispatchEscape(target) {
    target.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
  }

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
        zIndex: String(DIALOG_STICKY_Z + 100),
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
      // Dismiss the confirmation card first: it is a top z-index fixed
      // overlay and would cover the drawer's menu view. Back reopens the
      // card afterwards whenever the conversation is visible again.
      hideDialog();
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

  /** Long-press (touch) helper: fires once after LONG_PRESS_MS of an
   *  essentially stationary press; any movement or release cancels. */
  function attachLongPress(element, onLongPress) {
    let timer = 0;
    let startX = 0;
    let startY = 0;
    const cancel = () => {
      if (timer !== 0) {
        window.clearTimeout(timer);
        timer = 0;
      }
    };
    element.addEventListener("pointerdown", (event) => {
      if (!event.isPrimary) return;
      startX = event.clientX;
      startY = event.clientY;
      cancel();
      timer = window.setTimeout(() => {
        timer = 0;
        vibrate(15);
        onLongPress();
      }, LONG_PRESS_MS);
    });
    element.addEventListener("pointermove", (event) => {
      if (timer === 0) return;
      if (Math.hypot(event.clientX - startX, event.clientY - startY) > LONG_PRESS_SLOP_PX) cancel();
    });
    for (const type of ["pointerup", "pointercancel", "pointerleave"]) {
      element.addEventListener(type, cancel);
    }
    // Suppress the browser's own text long-press menu on the title.
    element.addEventListener("contextmenu", (event) => event.preventDefault());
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

  /* ------------------------------------------ plugins entry bottom sheet */

  /**
   * Tapping the drawer's plugins entry normally replaces the conversation
   * view in place. With this feature the tap is intercepted and the plugins
   * page is presented in a bottom sheet (like the Settings dialog): the
   * entry is tapped programmatically so the app renders the panel page, the
   * rendered page node is then MOVED into an overlay panel that slides up
   * from the bottom, and on close the node is moved back to its original
   * spot (React keeps working on moved nodes — all updates are by
   * reference). Closing via mask / close button / back key also unwinds the
   * panel page through the layered-close contract, landing back on the
   * conversation.
   */
  let pluginsSheetState = null;
  let pluginsSheetHandler = null;
  let autoClicking = false;

  const PLUGINS_SHEET_Z = DIALOG_STICKY_Z - 50;

  /** The fullscreen panel page the app renders into the main slot. */
  function findPluginsPageRoot() {
    const main = document.querySelector('[data-slot="main"]');
    if (!main) return null;
    const child = [...main.children].find(
      (el) =>
        isOnScreen(el) &&
        !el.hasAttribute("data-split-workspace") &&
        el.querySelector('[data-split-workspace]') === null,
    );
    return child instanceof HTMLElement ? child : null;
  }

  function pluginsSheetOpen() {
    return pluginsSheetState !== null;
  }


  const PLUGINS_SHEET_CSS = `
.mb-plugins-mask {
  position: fixed;
  inset: 0;
  z-index: ${PLUGINS_SHEET_Z - 1};
  background: rgba(0,0,0,0.42);
  opacity: 0;
  transition: opacity 220ms ease;
}
.mb-plugins-mask.mb-plugins-in { opacity: 1; }
.mb-plugins-sheet {
  position: fixed !important;
  left: 0 !important;
  right: 0 !important;
  bottom: 0 !important;
  top: auto !important;
  width: 100% !important;
  height: 92% !important;
  max-height: none !important;
  margin: 0 !important;
  z-index: ${PLUGINS_SHEET_Z} !important;
  background: Canvas !important;
  color: CanvasText !important;
  border-radius: 18px 18px 0 0 !important;
  box-shadow: 0 -12px 40px rgba(0,0,0,0.3) !important;
  transform: translateY(100%);
  transition: transform 260ms cubic-bezier(0.32, 0.72, 0, 1);
  overflow: hidden !important;
}
.mb-plugins-sheet.mb-plugins-in { transform: translateY(0); }
.mb-plugins-chrome {
  position: fixed;
  left: 0;
  right: 0;
  z-index: ${PLUGINS_SHEET_Z + 1};
  top: calc(8% + 4px);
  height: 0;
  pointer-events: none;
}
.mb-plugins-chrome .mb-plugins-grabber {
  position: absolute;
  left: 50%;
  top: 4px;
  transform: translateX(-50%);
  width: 44px;
  height: 4px;
  border-radius: 2px;
  background: color-mix(in srgb, CanvasText 24%, Canvas);
}
.mb-plugins-chrome .mb-plugins-close {
  position: absolute;
  right: 8px;
  top: -2px;
  width: 36px;
  height: 36px;
  border: none;
  background: transparent;
  border-radius: 10px;
  font-size: 16px;
  color: CanvasText;
  cursor: pointer;
  pointer-events: auto;
}
`;

  function openPluginsSheet() {
    if (pluginsSheetState !== null) return;
    autoClicking = true;
    try {
      document.querySelector('button[data-sidebar-entry="codexhost-plugins"]')?.click();
    } finally {
      autoClicking = false;
    }
    const started = performance.now();
    (function poll() {
      const root = findPluginsPageRoot();
      if (!(root instanceof HTMLElement)) {
        if (performance.now() - started > 3000) {
          debugLog("plugins sheet: page never rendered");
          return;
        }
        requestAnimationFrame(poll);
        return;
      }
      if (document.getElementById("mb-plugins-sheet-style") === null) {
        const style = document.createElement("style");
        style.id = "mb-plugins-sheet-style";
        style.textContent = PLUGINS_SHEET_CSS;
        document.head.append(style);
      }
      const mask = document.createElement("div");
      mask.className = "mb-plugins-mask";
      const chrome = document.createElement("div");
      chrome.className = "mb-plugins-chrome";
      const grabber = document.createElement("div");
      grabber.className = "mb-plugins-grabber";
      const close = document.createElement("button");
      close.type = "button";
      close.className = "mb-plugins-close";
      close.textContent = "\u2715";
      close.setAttribute("aria-label", "关闭");
      const dismiss = () => closePluginsSheet(true);
      close.addEventListener("click", dismiss);
      mask.addEventListener("click", dismiss);
      chrome.append(grabber, close);
      // The page node itself becomes the sheet via a fixed-position class —
      // it is never moved, so React reconciliation always sees exactly one
      // instance (moving it made the app re-render a second copy in main).
      root.classList.add("mb-plugins-sheet");
      document.body.append(mask, chrome);
      requestAnimationFrame(() => {
        mask.classList.add("mb-plugins-in");
        root.classList.add("mb-plugins-in");
      });
      pluginsSheetState = { root, mask, chrome };
      debugLog("plugins sheet open");
    })();
  }

  function closePluginsSheet(unwindPage) {
    const state = pluginsSheetState;
    if (state === null) return;
    pluginsSheetState = null;
    state.mask.classList.remove("mb-plugins-in");
    state.root.classList.remove("mb-plugins-in");
    state.chrome.style.opacity = "0";
    window.setTimeout(() => {
      state.root.classList.remove("mb-plugins-sheet");
      state.mask.remove();
      state.chrome.remove();
      debugLog("plugins sheet closed");
      if (unwindPage) {
        // The app has no "collapse panel" affordance on the phone — its own
        // way back to the conversation is selecting the session in the
        // drawer. Re-tap the currently selected session row to land back on
        // the conversation; if none exists (fresh page), at least re-open
        // the navigation drawer.
        const row = document.querySelector('[data-row-key^="session:"][aria-selected="true"]');
        if (row instanceof HTMLElement) {
          autoClicking = true;
          try {
            row.click();
          } finally {
            autoClicking = false;
          }
          debugLog("re-selected session");
        } else {
          const leading = document.querySelector("[data-shell-leading]");
          [...(leading?.querySelectorAll("button") ?? [])].find(isOnScreen)?.click();
          debugLog("no session row — reopened drawer");
        }
      }
    }, 260);
  }

  function applyPluginsDrawer(on) {
    if (on && pluginsSheetHandler === null) {
      const onClick = (event) => {
        if (autoClicking || !coarse.matches) return;
        const button =
          event.target instanceof Element
            ? event.target.closest('button[data-sidebar-entry="codexhost-plugins"]')
            : null;
        if (!button) return;
        event.preventDefault();
        event.stopPropagation();
        openPluginsSheet();
      };
      document.addEventListener("click", onClick, true);
      pluginsSheetHandler = onClick;
      debugLog("plugins drawer on");
    } else if (!on && pluginsSheetHandler !== null) {
      document.removeEventListener("click", pluginsSheetHandler, true);
      pluginsSheetHandler = null;
      if (pluginsSheetState !== null) {
        pluginsSheetState.root.classList.remove("mb-plugins-sheet", "mb-plugins-in");
        pluginsSheetState.mask.remove();
        pluginsSheetState.chrome.remove();
        pluginsSheetState = null;
      }
      debugLog("plugins drawer off");
    }
  }

  /* -------------------------------------------- auto-expand list windows */


  /**
   * The drawer windowes every group/parent to its first 5 children and
   * folds the rest into an overflow button ("展开显示"). The window size is
   * React-internal state a DOM extension cannot change, so instead every
   * overflow button is tapped programmatically until none remain — every
   * loaded session renders (equivalent to no limit). Scoped to the phone
   * drawer; collapse buttons (aria-expanded="true") are never touched.
   */
  let expandState = null; // { observer }

  const expandCooldown = new WeakMap(); // button -> last click timestamp

  function expandTick() {
    const drawer = document.querySelector("[data-phone-drawer]");
    if (!drawer) return;
    // The overflow button stays mounted after a tap (it widens the window by
    // one step and relabels "Show n more") until everything is revealed, when
    // it turns into the collapse control. So tapping is continuous, rate-
    // limited per button; only expand taps are targeted (aria-expanded
    // becomes "true" once it turns into the collapse control).
    const now = performance.now();
    let clicks = 0;
    for (const button of drawer.querySelectorAll('button[class*="sessionOverflowButton"]')) {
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
[data-phone-drawer] [class*="settingsArea"] { display: none !important; }
/* Trim the core-rendered logo row (#1957): no new-session button, and the
   settings trigger shows a bare gear icon (deployed builds still render a
   "设置" text label next to it). */
[data-phone-drawer] [class*="logoNewSession"] { display: none !important; }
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
    // Match the settings trigger by class, never "first button": the same
    // settingsArea also holds the ConnectionIndicator spinner, which races
    // the trigger's render and would occasionally get adopted instead.
    const settings =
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

  /* ------------------------------------------------------- confirm dialog */

  function dialogOpen() {
    return dialog !== null && dialog.isConnected;
  }

  function buildDialog() {
    const root = document.createElement("div");
    root.setAttribute("data-mobile-back-dialog", "");
    root.setAttribute("role", "dialog");
    root.setAttribute("aria-modal", "true");
    root.setAttribute("aria-label", texts.title);
    Object.assign(root.style, {
      position: "fixed",
      inset: "0",
      zIndex: String(DIALOG_STICKY_Z),
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      padding: "24px",
      background: "rgba(0,0,0,0.42)",
    });

    const card = document.createElement("div");
    card.setAttribute("data-mobile-back-card", "");
    Object.assign(card.style, {
      background: "Canvas",
      color: "CanvasText",
      border: "1px solid rgba(128,128,128,0.35)",
      borderRadius: "16px",
      boxShadow: "0 12px 40px rgba(0,0,0,0.35)",
      maxWidth: "340px",
      width: "100%",
      padding: "20px 20px 16px",
      fontFamily: "inherit",
      fontSize: "14px",
      lineHeight: "1.5",
    });

    const title = document.createElement("div");
    title.textContent = texts.title;
    // Long-press surface: keep the platform's text-selection / callout UI out
    // of the way so the press is ours to interpret.
    Object.assign(title.style, {
      fontSize: "16px",
      fontWeight: "600",
      marginBottom: "8px",
      cursor: "default",
      userSelect: "none",
      WebkitUserSelect: "none",
      WebkitTouchCallout: "none",
    });
    attachLongPress(title, () => {
      if (!dialogOpen()) return;
      const rect = title.getBoundingClientRect();
      const origin = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      if (!openSessionMenu(origin)) vibrate(80);
    });
    debugLog("confirm card shown");

    const body = document.createElement("div");
    body.textContent = texts.body;
    Object.assign(body.style, {
      color: "color-mix(in srgb, CanvasText 72%, Canvas)",
      marginBottom: "6px",
    });

    const hint = document.createElement("div");
    hint.textContent = texts.hint;
    Object.assign(hint.style, {
      fontSize: "12px",
      color: "color-mix(in srgb, CanvasText 55%, Canvas)",
      marginBottom: "18px",
    });

    const row = document.createElement("div");
    Object.assign(row.style, {
      display: "flex",
      gap: "10px",
      justifyContent: "flex-end",
    });

    const stay = document.createElement("button");
    stay.type = "button";
    stay.textContent = texts.stay;
    Object.assign(stay.style, {
      font: "inherit",
      padding: "8px 16px",
      borderRadius: "10px",
      border: "1px solid rgba(128,128,128,0.4)",
      background: "transparent",
      color: "inherit",
      cursor: "pointer",
    });

    const leave = document.createElement("button");
    leave.type = "button";
    leave.textContent = texts.leave;
    Object.assign(leave.style, {
      font: "inherit",
      padding: "8px 16px",
      borderRadius: "10px",
      border: "none",
      background: "#dc2626",
      color: "#fff",
      cursor: "pointer",
    });

    row.append(stay, leave);
    card.append(title, body, hint, row);
    root.append(card);

    stay.addEventListener("click", () => hideDialog());
    root.addEventListener("click", (event) => {
      if (event.target === root) hideDialog();
    });
    leave.addEventListener("click", () => leaveNow());

    return { root, card };
  }

  function showLeaveDialog() {
    if (dialogOpen()) return;
    if (dialog === null || dialogCard === null) {
      const built = buildDialog();
      dialog = built.root;
      dialogCard = built.card;
    }
    document.body.append(dialog);
    dialogCard.querySelector("button")?.focus({ preventScroll: true });
  }

  function hideDialog() {
    if (dialogOpen()) dialog.remove();
  }

  /* ------------------------------------------------------------- leave */

  function leaveNow() {
    leaving = true;
    hideDialog();
    // Stack while the dialog was open: [… previous page, app, guard].
    // Going back two entries lands on whatever preceded the app — the same
    // destination a native back would have reached without the guard.
    window.history.go(-2);
  }

  /* ---------------------------------------------------------- popstate */

  function onPopState() {
    if (!coarse.matches) return;
    // Always restore the sentinel first so a rushed extra back press can
    // never drain past the guard and exit the app without asking.
    pushGuard();
    if (leaving) {
      // The popstate caused by our own history.go(-2) within the same
      // document (e.g. there was no previous page): re-arm for the next try.
      leaving = false;
      return;
    }
    if (dialogOpen()) {
      // Second back while confirming = "stay" (Android convention).
      hideDialog();
      return;
    }
    if (pluginsSheetOpen()) {
      closePluginsSheet(false);
      return;
    }
    if (!closeTopOverlay()) showLeaveDialog();
  }

  /* ----------------------------------------------------------- wiring */

  let backOn = true;
  let logoOn = true;

  const applySettings = (values) => {
    if (!values || typeof values !== "object") return;
    const nextBack = values.backGuard !== false;
    const nextLogo = values.logoControls !== false;
    applyCompactSidebar(values.compactSidebar !== false);
    applyAutoExpand(values.autoExpand === true);
    if (nextLogo !== logoOn) {
      logoOn = nextLogo;
      if (logoOn) applyLogoControls();
      else teardownLogoControls();
    }
    if (nextBack !== backOn) {
      backOn = nextBack;
      if (backOn) {
        window.addEventListener("popstate", onPopState);
        queueMicrotask(pushGuard);
      } else {
        // The sentinel entry stays armed; the first native back consumes it,
        // every later one behaves natively.
        window.removeEventListener("popstate", onPopState);
      }
    }
    debugLog(`settings back:${backOn ? "on" : "off"} logo:${logoOn ? "on" : "off"}`);
  };

  window.addEventListener("popstate", onPopState);
  if (coarse.matches) {
    // Seed the sentinel once so the first hardware back is ours to interpret.
    queueMicrotask(pushGuard);
  }
  applyLogoControls();
  applyPluginsDrawer(true);
  applyHideContextPill(true);

  wireHeaderLongPress(api.signal);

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
    window.removeEventListener("popstate", onPopState);
    teardownLogoControls();
    applyCompactSidebar(false);
    applyAutoExpand(false);
    hideDialog();
  });
}
