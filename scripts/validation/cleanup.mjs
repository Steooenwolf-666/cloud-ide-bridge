import { VERDICT } from './policy.mjs';

const RESOLUTION_ACTIONS = new Set(['inspect', 'wait']);

function unique(values) {
  return [...new Set(values)];
}

function step(action, taskId, operationIds, reason, when) {
  return {
    action,
    taskId,
    operationIds: unique(operationIds),
    reason,
    ...(when === undefined ? {} : { when }),
  };
}

function evidenceFor(verdict) {
  return verdict?.evidence ?? verdict;
}

function normalizeOperationVerdicts(operationVerdicts) {
  if (!Array.isArray(operationVerdicts)) {
    throw new TypeError('operationVerdicts must be an array');
  }
  return operationVerdicts.map(item => {
    const evidence = evidenceFor(item);
    return {
      evidence,
      verdict: Object.values(VERDICT).includes(item?.verdict)
        ? item.verdict
        : VERDICT.UNKNOWN,
    };
  });
}

function latestOperationVerdicts(operationVerdicts) {
  const latest = new Map();
  const withoutOperationId = [];
  for (const entry of operationVerdicts) {
    const operationId = entry.evidence?.operationId;
    if (typeof operationId === 'string' && operationId.length > 0) {
      latest.set(operationId, entry);
    } else {
      withoutOperationId.push(entry);
    }
  }
  return [...latest.values(), ...withoutOperationId];
}

function operationsForTask(operationVerdicts, taskId) {
  return latestOperationVerdicts(
    normalizeOperationVerdicts(operationVerdicts)
      .filter(entry => entry.evidence?.taskId === taskId),
  );
}

export function hasUnresolvedOperations(operationVerdicts, taskId) {
  return operationsForTask(operationVerdicts, taskId).some(entry =>
    entry.verdict === VERDICT.UNKNOWN ||
    entry.verdict === VERDICT.NON_TERMINAL);
}

export function hasOperationsOfKind(operationVerdicts, taskId, kinds) {
  if (!Array.isArray(kinds)) {
    throw new TypeError('kinds must be an array');
  }
  const allowed = new Set(kinds);
  return operationsForTask(operationVerdicts, taskId)
    .some(entry => allowed.has(entry.evidence?.kind));
}

export function planCleanup(operationVerdicts, taskEvidence) {
  const taskId = taskEvidence?.taskId;
  if (typeof taskId !== 'string' || taskId.length === 0) {
    throw new TypeError('taskEvidence.taskId is required');
  }

  const entries = operationsForTask(operationVerdicts, taskId);
  const allOperationIds = entries.map(entry => entry.evidence.operationId).filter(Boolean);
  const unknown = entries.filter(entry => entry.verdict === VERDICT.UNKNOWN);
  const nonTerminal = entries.filter(entry => entry.verdict === VERDICT.NON_TERMINAL);
  const unknownOperationIds = unknown
    .map(entry => entry.evidence.operationId)
    .filter(Boolean);
  const nonTerminalOperationIds = nonTerminal
    .map(entry => entry.evidence.operationId)
    .filter(Boolean);
  const ownsTask = taskEvidence?.ownsTask === true;
  const canInspect = taskEvidence?.capabilities?.inspect === true;
  const canCancel = taskEvidence?.capabilities?.cancel === true;
  const allowAbandonUnknown = taskEvidence?.allowAbandonUnknown === true;

  if (!ownsTask) {
    return {
      taskId,
      steps: [step(
        'leave_open',
        taskId,
        allOperationIds,
        'task ownership is not proved',
      )],
    };
  }

  if (entries.length === 0) {
    return {
      taskId,
      steps: [step('close', taskId, [], 'owned task has no recorded operations')],
    };
  }

  const unknownKinds = new Set(unknown.map(entry => entry.evidence.kind));
  const commandUnknown = unknownKinds.has('command') || unknownKinds.has('background');
  const hasUnclassifiedUnknown = unknownKinds.has('unknown');
  if (commandUnknown || hasUnclassifiedUnknown) {
    const reason = commandUnknown
      ? 'command or background result is unknown; cancellation is required'
      : 'an unknown operation kind cannot be cleaned safely';
    return {
      taskId,
      steps: [commandUnknown && canCancel
        ? step('cancel', taskId, unknownOperationIds, reason)
        : step('leave_open', taskId, unknownOperationIds, reason)],
    };
  }

  const fileUnknownIds = unknown
    .filter(entry => ['file', 'transfer'].includes(entry.evidence.kind))
    .map(entry => entry.evidence.operationId)
    .filter(Boolean);
  const steps = [];
  const hasWait = nonTerminal.length > 0;
  const hasFileUnknown = unknown.some(entry =>
    ['file', 'transfer'].includes(entry.evidence.kind));
  const hasInspection = hasFileUnknown && fileUnknownIds.length > 0 && canInspect;

  if (hasWait) {
    steps.push(step(
      'wait',
      taskId,
      nonTerminalOperationIds,
      'non-terminal operation must settle before cleanup',
    ));
    steps.push(step(
      'leave_open',
      taskId,
      nonTerminalOperationIds,
      'operation remained non-terminal after waiting',
      { step: 'wait', resolved: false },
    ));
  }

  if (hasInspection) {
    steps.push(step(
      'inspect',
      taskId,
      fileUnknownIds,
      'file or transfer result is unknown; inspect before closing',
      hasWait ? { step: 'wait', resolved: true } : undefined,
    ));
  }

  const closeCondition = hasInspection
    ? { step: 'inspect', resolved: true }
    : hasWait
      ? { step: 'wait', resolved: true }
      : undefined;
  if (!hasFileUnknown || hasInspection) {
    steps.push(step(
      'close',
      taskId,
      allOperationIds,
      hasInspection
        ? 'inspection proved the unknown operation settled; close the task'
        : 'all operations settled; close the task',
      closeCondition,
    ));
  }

  const unresolvedCondition = hasInspection
    ? { step: 'inspect', resolved: false }
    : hasWait
      ? { step: 'wait', resolved: true }
      : undefined;
  if (hasFileUnknown) {
    const canAbandon = allowAbandonUnknown && canCancel;
    steps.push(step(
      canAbandon ? 'cancel' : 'leave_open',
      taskId,
      fileUnknownIds,
      canAbandon
        ? 'inspection remained unresolved; explicit abandonment permits cancellation'
        : canInspect
          ? 'inspection remained unresolved and abandonment is not permitted'
          : !canCancel
            ? 'unknown result cannot be cancelled without cancellation authority'
            : 'unknown result has no inspection path and abandonment is not permitted',
      unresolvedCondition,
    ));
  }

  return { taskId, steps };
}

function conditionMatches(condition, resolutions) {
  if (condition === undefined) return true;
  return resolutions.has(condition.step) &&
    resolutions.get(condition.step) === condition.resolved;
}

function skippedResult(step_, reason) {
  return {
    action: step_.action,
    taskId: step_.taskId,
    operationIds: step_.operationIds,
    reason: step_.reason,
    status: 'skipped',
    skipReason: reason,
  };
}

export async function executeCleanupPlan(plan, actionAdapter) {
  if (!plan || typeof plan.taskId !== 'string' || !Array.isArray(plan.steps)) {
    throw new TypeError('a cleanup plan with a taskId and steps is required');
  }
  if (typeof actionAdapter !== 'function') {
    throw new TypeError('a cleanup action adapter is required');
  }

  const resolutions = new Map();
  const results = [];
  let stopped = false;
  for (const step_ of plan.steps) {
    if (stopped) {
      results.push(skippedResult(step_, 'an earlier cleanup step failed'));
      continue;
    }
    if (!conditionMatches(step_.when, resolutions)) {
      results.push(skippedResult(step_, 'cleanup condition was not met'));
      continue;
    }
    if (step_.action === 'leave_open') {
      results.push({
        action: step_.action,
        taskId: step_.taskId,
        operationIds: step_.operationIds,
        reason: step_.reason,
        status: 'left_open',
      });
      stopped = true;
      continue;
    }
    if (!RESOLUTION_ACTIONS.has(step_.action) &&
        !['close', 'cancel'].includes(step_.action)) {
      results.push({
        action: step_.action,
        taskId: step_.taskId,
        operationIds: step_.operationIds,
        reason: step_.reason,
        status: 'failed',
        error: `unsupported cleanup action: ${step_.action}`,
      });
      stopped = true;
      continue;
    }

    let actionResult;
    try {
      actionResult = await actionAdapter({ ...step_ });
    } catch (error) {
      results.push({
        action: step_.action,
        taskId: step_.taskId,
        operationIds: step_.operationIds,
        reason: step_.reason,
        status: 'failed',
        error: String(error?.message ?? error),
      });
      stopped = true;
      continue;
    }
    if (actionResult?.ok !== true) {
      results.push({
        action: step_.action,
        taskId: step_.taskId,
        operationIds: step_.operationIds,
        reason: step_.reason,
        status: 'failed',
        error: String(actionResult?.error?.message ?? actionResult?.error ?? 'cleanup action failed'),
        result: actionResult,
      });
      stopped = true;
      continue;
    }
    if (RESOLUTION_ACTIONS.has(step_.action) &&
        typeof actionResult.resolved !== 'boolean') {
      results.push({
        action: step_.action,
        taskId: step_.taskId,
        operationIds: step_.operationIds,
        reason: step_.reason,
        status: 'failed',
        error: 'resolution action did not report whether the operation settled',
        result: actionResult,
      });
      stopped = true;
      continue;
    }

    const resolved = RESOLUTION_ACTIONS.has(step_.action)
      ? actionResult.resolved
      : null;
    if (resolved !== null) resolutions.set(step_.action, resolved);
    results.push({
      action: step_.action,
      taskId: step_.taskId,
      operationIds: step_.operationIds,
      reason: step_.reason,
      status: 'succeeded',
      ...(resolved === null ? {} : { resolved }),
      result: actionResult,
    });
  }

  const failed = results.some(result =>
    result.status === 'failed' || result.status === 'left_open');
  const terminalActionSucceeded = results.some(result =>
    result.status === 'succeeded' &&
    ['close', 'cancel'].includes(result.action));
  return {
    taskId: plan.taskId,
    ok: !failed && terminalActionSucceeded,
    steps: results,
  };
}

