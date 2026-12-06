# Never Auto-Trust Workspace Trust Dialogs

Code-server prompts with a Workspace Trust modal (`.monaco-dialog-box`) the first time a Cloud Root is opened, which blocks the command palette and prevents Transfer Bridge activation. We decided to detect this modal and fail with `workspace_trust_required` (requiring the human user to click Trust in the browser) rather than auto-clicking "Yes, I trust the authors" or auto-clicking it via an adapter.

Auto-clicking trust would make cold starts on new directories frictionless, so a future reader may wonder why CIDE stops instead of clicking the button. That trade-off is deliberate: trusting an arbitrary remote folder enables workspace extensions and tasks to run unattended, which violates CIDE's boundary of never escalating or bypassing workspace-level trust decisions on the user's behalf.
