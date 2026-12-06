import { DEFAULT_ADAPTER, getBuiltinAdapter } from './adapter.mjs';

export const PORTAL_KINDS = [
  'workbench', 'login_required', 'sso_expired', 'sso_page', 'portal_error', 'blank', 'unknown',
];

// Runs inside one frame. Kept serializable: no closure over Node values.
export function inspectFrame() {
  const dialog = document.querySelector('custom-dialog, [role="dialog"]');
  const visible = Boolean(dialog) && (
    dialog.hasAttribute('open') ||
    (dialog.offsetParent !== null && getComputedStyle(dialog).visibility !== 'hidden')
  );
  const buttons = [];
  const root = dialog && (dialog.shadowRoot || dialog);
  if (root) {
    for (const element of root.querySelectorAll('button, [role=button], .dialog-footer *')) {
      const label = (element.innerText || element.textContent || '').trim();
      if (label && label.length <= 20) buttons.push(label);
    }
  }
  return {
    href: location.href,
    title: document.title,
    text: (document.body && document.body.innerText ? document.body.innerText : '').slice(0, 4000),
    bodyChars: document.body ? document.body.innerHTML.length : 0,
    workbench: Boolean(document.querySelector('.monaco-workbench')),
    dialogOpen: visible,
    dialogTitle: dialog ? (dialog.getAttribute('title') || '') : '',
    buttons: [...new Set(buttons)],
  };
}

export function classify({ frames, entryUrl, adapter = getBuiltinAdapter(DEFAULT_ADAPTER) }) {
  return adapter.classifyPortalState(frames, entryUrl);
}

// The label the page offers, so the refusal can quote it instead of inventing a reason.
export function describe(kind, evidence) {
  if (kind === 'sso_expired') {
    return `the portal reports the session is gone (${evidence?.dialog || 'login prompt'})`;
  }
  if (kind === 'sso_page' || kind === 'login_required') {
    return 'the profile is on a login or authentication page and needs user login';
  }
  if (kind === 'portal_error') {
    return 'the portal returned an error page instead of the workspace';
  }
  if (kind === 'blank') return 'the portal rendered an empty page';
  return 'the portal did not reach a VS Code workbench';
}
