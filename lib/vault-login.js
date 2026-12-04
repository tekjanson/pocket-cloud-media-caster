"use strict";

const { loadShared } = require("./shared-loader");
const { detectServiceFromUrl } = require("./services");

const EMAIL_INPUT_SELECTORS = [
  'input[name="userLoginId"]',
  'input[id="ap_email"]',
  'input[name="identifier"]',
  'input[type="email"]',
  'input[autocomplete*="username"]',
  'input[autocomplete*="email"]',
  'input[name="email"]',
  'input[name="username"]',
  'input[type="text"]',
];

const FOCUS_VISIBLE_INPUT_JS = (selectors) => `(() => {
  const sels = ${JSON.stringify(selectors)};
  for (const sel of sels) {
    const nodes = Array.from(document.querySelectorAll(sel));
    for (const el of nodes) {
      if (!el || el.disabled || el.readOnly) continue;
      const cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (cs && (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0')) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 20 || r.height < 12 || el.offsetParent === null) continue;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r2 = el.getBoundingClientRect();
      const cx = Math.round(r2.left + r2.width / 2);
      const cy = Math.round(r2.top + r2.height / 2);
      if (typeof document.elementFromPoint === 'function') {
        const hit = document.elementFromPoint(cx, cy);
        if (hit && hit !== el && !el.contains(hit) && (hit.tagName === 'BUTTON' || (hit.closest && hit.closest('button')))) continue;
      }
      el.focus();
      return {
        found: true,
        selector: sel,
        type: el.type || 'text',
        cx,
        cy,
      };
    }
  }
  return { found: false };
})()`;

const CLEAR_ACTIVE_INPUT_JS = `(() => {
  const el = document.activeElement;
  if (!el || !('value' in el)) return false;
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
  if (desc && desc.set) desc.set.call(el, '');
  else el.value = '';
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`;

const TRIGGER_CHANGE_JS = `(() => {
  const el = document.activeElement;
  if (!el) return false;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`;

const CLICK_SUBMIT_OR_NEXT_JS = `(() => {
  const submitSelectors = [
    'button[type="submit"]',
    'input[type="submit"]',
    '#continue',
    '#signInSubmit',
    '[data-uia="login-submit-button"]',
    '[data-testid="login-continue-button"]',
    '[data-testid="submit-btn"]',
    '#identifierNext button',
    '#passwordNext button',
  ];
  for (const sel of submitSelectors) {
    const el = document.querySelector(sel);
    if (el && !el.disabled && el.offsetParent !== null) {
      el.click();
      return { clicked: true, selector: sel };
    }
  }
  const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
  for (const btn of btns) {
    const txt = (btn.innerText || btn.getAttribute('aria-label') || '').trim();
    if (/^(sign\\s*in|log\\s*in|next|continue|submit)$/i.test(txt) && btn.offsetParent !== null) {
      btn.click();
      return { clicked: true, label: txt.slice(0, 40) };
    }
  }
  return { clicked: false };
})()`;

/**
 * Create an air-gapped Waymark Vault auto-login helper for Media Caster.
 */
function createVaultLoginHelper(opts = {}) {
  let cachedVault = opts.vaultClient || null;

  function getVault() {
    if (cachedVault) return cachedVault;
    const vaultMod = loadShared("vault");
    cachedVault = vaultMod.createVaultClient();
    return cachedVault;
  }

  /**
   * Return strictly non-secret vault metadata safe for HTTP responses and UI display.
   */
  async function getSafeVaultStatus() {
    try {
      const vault = getVault();
      const status = await vault.getMetadataStatus();
      const entries = Array.isArray(status.entries) ? status.entries : [];
      return {
        ok: true,
        configured: Boolean(status.configured),
        keyPresent: Boolean(status.keyPresent),
        keyFingerprint: status.keyFingerprint || null,
        serviceAccountPresent: Boolean(status.serviceAccountPresent),
        sheetUrl: status.sheetUrl || null,
        entriesCount: entries.length,
        availableServices: entries
          .filter((e) => e.hasUsername && e.hasPassword && e.canDecrypt)
          .map((e) => e.serviceId || e.site)
          .filter(Boolean),
        error: status.error || null,
      };
    } catch (err) {
      return {
        ok: true,
        configured: false,
        keyPresent: false,
        keyFingerprint: null,
        serviceAccountPresent: false,
        sheetUrl: null,
        entriesCount: 0,
        availableServices: [],
        error: err.message,
      };
    }
  }

  /**
   * Resolve credentials in-process and inject them via CDP insertText without exposing secrets.
   */
  async function autoLoginWithVault({ cdp, browser, serviceId = null } = {}) {
    if (!cdp || !browser) {
      throw Object.assign(new Error("CDP browser controller is required"), { statusCode: 500 });
    }
    if (!(await cdp.isReachable())) {
      throw Object.assign(new Error("Browser is not running — open a streaming service first"), { statusCode: 409 });
    }

    let effectiveService = String(serviceId || "").trim().toLowerCase();
    if (!effectiveService) {
      const player = await browser.getPlayerState();
      const detected = detectServiceFromUrl(player && player.url);
      effectiveService = detected ? detected.id : "";
    }
    if (!effectiveService) {
      throw Object.assign(new Error("Could not determine streaming service for vault auto-login"), { statusCode: 400 });
    }

    const vault = getVault();
    const secret = await vault.resolveSecret(effectiveService);
    if (!secret.username || !secret.password) {
      throw Object.assign(
        new Error(`Vault entry for '${effectiveService}' is missing username or password in Waymark`),
        { statusCode: 400 }
      );
    }

    async function fillFocusedField(focusInfo, value) {
      if (focusInfo && typeof focusInfo.cx === "number" && typeof focusInfo.cy === "number" && typeof cdp.dispatchClick === "function") {
        await cdp.dispatchClick(focusInfo.cx, focusInfo.cy);
      }
      await cdp.evaluate(CLEAR_ACTIVE_INPUT_JS, { userGesture: true }).catch(() => {});
      await cdp.insertText(value, { submit: false });
      await cdp.evaluate(TRIGGER_CHANGE_JS, { userGesture: true }).catch(() => {});
    }

    let filledUsername = false;
    let filledPassword = false;
    let submitted = false;

    const userFocus = await cdp.evaluate(FOCUS_VISIBLE_INPUT_JS(EMAIL_INPUT_SELECTORS), { userGesture: true });
    if (userFocus && userFocus.found) {
      await fillFocusedField(userFocus, secret.username);
      filledUsername = true;
    }

    let passFocus = await cdp.evaluate(FOCUS_VISIBLE_INPUT_JS(['input[type="password"]']), { userGesture: true });
    if ((!passFocus || !passFocus.found) && filledUsername) {
      const nextBtn = await cdp.evaluate(CLICK_SUBMIT_OR_NEXT_JS, { userGesture: true }).catch(() => ({ clicked: false }));
      if (!nextBtn || !nextBtn.clicked) {
        await cdp.dispatchKey("Enter");
      }
      await new Promise((r) => setTimeout(r, 1800));
      passFocus = await cdp.evaluate(FOCUS_VISIBLE_INPUT_JS(['input[type="password"]']), { userGesture: true });
    }

    if (passFocus && passFocus.found) {
      await fillFocusedField(passFocus, secret.password);
      filledPassword = true;
      const subBtn = await cdp.evaluate(CLICK_SUBMIT_OR_NEXT_JS, { userGesture: true }).catch(() => ({ clicked: false }));
      if (!subBtn || !subBtn.clicked) {
        await cdp.dispatchKey("Enter");
      }
      submitted = true;
    }

    if (!filledUsername && !filledPassword) {
      throw Object.assign(new Error("No visible login form fields detected on the current page"), { statusCode: 409 });
    }

    return {
      ok: true,
      serviceId: effectiveService,
      filledUsername,
      filledPassword,
      submitted,
      message: filledPassword
        ? `Filled credentials from Waymark Vault for ${effectiveService}.`
        : `Filled username for ${effectiveService}; complete next step on screen if prompted.`,
    };
  }

  return {
    getSafeVaultStatus,
    autoLoginWithVault,
  };
}

module.exports = {
  createVaultLoginHelper,
};
