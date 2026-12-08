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

const TEXT = {
  zh: {
    title: "离开会话？",
    body: "你即将返回上一页面，当前会话仅做后台保留，未发送的内容不会被保存。",
    stay: "留在此页",
    leave: "离开",
  },
  en: {
    title: "Leave the session?",
    body: "You are about to go back to the previous page. The session stays in the background; unsent drafts are not saved.",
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
    Object.assign(title.style, { fontSize: "16px", fontWeight: "600", marginBottom: "8px" });

    const body = document.createElement("div");
    body.textContent = texts.body;
    Object.assign(body.style, {
      color: "color-mix(in srgb, CanvasText 72%, Canvas)",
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
    card.append(title, body, row);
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
    if (!closeTopOverlay()) showLeaveDialog();
  }

  /* ----------------------------------------------------------- wiring */

  window.addEventListener("popstate", onPopState);

  if (coarse.matches) {
    // Seed the sentinel once so the first hardware back is ours to interpret.
    queueMicrotask(pushGuard);
  }

  api.signal.addEventListener("abort", () => {
    window.removeEventListener("popstate", onPopState);
    hideDialog();
  });
}
