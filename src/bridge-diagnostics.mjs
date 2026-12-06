export const BRIDGE_EXTENSIONS_DIR_HINT =
  'If the Transfer Bridge VSIX is installed, verify the running code-server ' +
  '--extensions-dir and --user-data-dir flags.';

/**
 * Returns diagnostic hints for live tasks running without an active Transfer Bridge.
 * @param {Array<{ taskId?: string, status?: string, bridgeInstanceId?: string | null }>} tasks
 * @returns {Array<{ kind: string, message: string, taskIds: string[] }>}
 */
export function bridgeDiagnostics(tasks = []) {
  if (!Array.isArray(tasks)) return [];
  const taskIds = tasks
    .filter(task =>
      task &&
      task.bridgeInstanceId === null &&
      task.status !== 'target_closed' &&
      task.status !== 'browser_disconnected')
    .map(task => task.taskId)
    .filter(id => typeof id === 'string' && id.length > 0);
  if (taskIds.length === 0) return [];
  return [
    {
      kind: 'transfer_bridge_inactive',
      message: BRIDGE_EXTENSIONS_DIR_HINT,
      taskIds,
    },
  ];
}
