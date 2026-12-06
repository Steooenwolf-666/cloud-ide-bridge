import {
  buildTaskUrl,
  isWorkbenchFrame,
  validateEntryUrl,
  verifyFrameOrigin,
  verifyTargetUrl,
} from './generic-codeserver.mjs';

const SSO_TEXT = /session\s*expired|re-?login|sign\s*in\s*again|登录失效|重新登录|会话(?:已)?过期/i;
const ERROR_TEXT = /^Error:|<!doctype html>|Internal Server Error|502 Bad Gateway|503 Service/i;

function summarize(frames) {
  return {
    url: frames[0]?.state?.href ?? null,
    title: frames[0]?.state?.title ?? null,
    text: (frames.find(frame => frame.state?.text?.trim())?.state.text ?? '').trim().slice(0, 400),
    frames: frames.length,
    answered: frames.filter(frame => frame.state).length,
    workbench: frames.some(frame => frame.state?.workbench === true),
    dialog: frames.find(frame => frame.state?.dialogOpen)?.state?.dialogTitle ?? null,
  };
}

// Browser-side helper: clicks affirmative button inside a Shadow DOM modal dialog (e.g. custom-dialog).
function clickDialogConfirmInPage() {
  const dialog = document.querySelector('custom-dialog, [role="dialog"]');
  if (!dialog) return null;
  const scopes = [dialog.shadowRoot, dialog].filter(Boolean);
  const candidates = scopes.flatMap(scope =>
    [...scope.querySelectorAll('button, [role=button], .dialog-footer *')]);
  const labelled = candidates.find(element =>
    /confirm|continue|sign in|re-login|确认|确定|去登录|重新登录/i.test(
      element.innerText || element.textContent || '',
    ));
  const button = labelled ?? (candidates.length === 1 ? candidates[0] : null);
  if (!button) return null;
  button.click();
  return (button.innerText || button.textContent || '').trim();
}

// Browser-side helper: switches a multi-tab SSO login page to its QR tab if not already active.
function clickQrTabInPage() {
  const clickable = element => {
    for (let node = element; node; node = node.parentElement) {
      const tag = node.tagName;
      if (tag === 'BUTTON' || tag === 'A' || node.getAttribute('role') === 'button' ||
          node.getAttribute('role') === 'tab') return node;
    }
    return null;
  };
  const labeled = [...document.querySelectorAll('a, button, [role=tab], [role=button], li, span, div')]
    .filter(element => element.children.length === 0 &&
      /qr\s*code|scan\s*to\s*sign\s*in|扫码登录|二维码登录|扫码/i.test((element.textContent || '').trim()))
    .map(element => clickable(element))
    .filter(Boolean);
  const target = labeled[0];
  if (!target) return null;
  const active = target.getAttribute('aria-selected') === 'true' ||
    /active|selected|current/.test(String(target.className));
  if (active) return null;
  target.click();
  return (target.textContent || '').trim().slice(0, 20);
}

export {
  buildTaskUrl,
  isWorkbenchFrame,
  validateEntryUrl,
  verifyFrameOrigin,
  verifyTargetUrl,
};

export function classifyPortalState(frames, entryUrl) {
  const answered = frames.filter(frame => frame.state);
  const workbench = answered.find(frame => isWorkbenchFrame(frame));
  if (workbench) {
    return { kind: 'workbench', frame: workbench, evidence: summarize(answered) };
  }
  const dialog = answered.find(frame =>
    frame.state.dialogOpen && (SSO_TEXT.test(frame.state.dialogTitle ?? '') ||
      SSO_TEXT.test(frame.state.text ?? '') || (frame.state.buttons?.length ?? 0) > 0));
  if (dialog) {
    return { kind: 'sso_expired', frame: dialog, evidence: summarize(answered) };
  }
  const loginSurface = answered.find(frame => {
    let path = '';
    try { path = new URL(frame.state.href).pathname; } catch {}
    return /\/login\b/.test(path) || /qr\s*code|sign\s*in|扫码登录|二维码登录/i.test(frame.state.text ?? '');
  });
  if (loginSurface) {
    return { kind: 'sso_page', frame: loginSurface, evidence: summarize(answered) };
  }
  const errored = answered.find(frame => ERROR_TEXT.test((frame.state.text ?? '').trim()));
  if (errored) {
    return { kind: 'portal_error', frame: errored, evidence: summarize(answered) };
  }
  if (answered.every(frame => (frame.state.text ?? '').trim() === '')) {
    return { kind: 'blank', evidence: summarize(answered) };
  }
  if (entryUrl && answered.some(frame => frame.state.href?.startsWith('https://') &&
      !frame.state.href.startsWith(entryUrl))) {
    return { kind: 'unknown', evidence: summarize(answered) };
  }
  return { kind: 'unknown', evidence: summarize(answered) };
}

export async function advanceLoginSurface(frame, helpers = {}) {
  if (!frame) return null;
  const click = helpers.clickInFrame ?? (async (targetFrame, fn) => targetFrame.evaluate(fn));
  const confirm = await click(frame, clickDialogConfirmInPage, 'sso dialog confirm');
  if (confirm) return { action: 'dialog_confirm', label: confirm };
  const qr = await click(frame, clickQrTabInPage, 'sso qr tab');
  if (qr) return { action: 'qr_tab', label: qr };
  return null;
}

export default {
  name: 'custom-sso-example',
  validateEntryUrl,
  buildTaskUrl,
  verifyTargetUrl,
  isWorkbenchFrame,
  verifyFrameOrigin,
  classifyPortalState,
  advanceLoginSurface,
};
