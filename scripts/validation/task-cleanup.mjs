import {
  executeCleanupPlan,
  planCleanup,
} from './cleanup.mjs';
import {
  applyTaskTransportEvidence,
  cliCallSucceeded,
  evidenceFromCall,
  transportMatches,
} from './observe.mjs';
import { VERDICT, classifyInspectionOperation } from './policy.mjs';

const SUCCESSFUL_CLOSE_STATUSES = new Set(['closed', 'already_closed', 'not_found']);

export function successfulTaskCloseReceipt(reply) {
  return reply?.ok === true &&
    SUCCESSFUL_CLOSE_STATUSES.has(reply.data?.status);
}

export async function cleanupTaskWithCli({
  taskId,
  verdicts,
  invoke,
  closeArguments,
  inspectArguments,
  statusArguments,
  timeoutMs = 60_000,
  ownsTask = true,
  allowAbandonUnknown = false,
}) {
  if (typeof invoke !== 'function' ||
      typeof closeArguments !== 'function' ||
      typeof inspectArguments !== 'function' ||
      typeof statusArguments !== 'function') {
    throw new TypeError('CLI task cleanup callbacks are required');
  }
  const plan = planCleanup(verdicts, {
    taskId,
    ownsTask,
    capabilities: { inspect: true, cancel: true },
    allowAbandonUnknown,
  });
  const operations = [];
  const actionAdapter = async step => {
    if (step.action === 'close' || step.action === 'cancel') {
      const call = await invoke(
        closeArguments(taskId, step.action === 'cancel'),
        timeoutMs,
      );
      const succeeded = cliCallSucceeded(call) &&
        successfulTaskCloseReceipt(call.reply);
      return {
        ok: succeeded,
        status: call.reply?.data?.status ?? 'unknown',
        receipt: call.reply,
        ...(succeeded ? {} : {
          error: call.reply?.error ?? 'task close receipt was not explicit success',
        }),
      };
    }
    if (step.action === 'wait') {
      const call = await invoke(statusArguments(taskId), timeoutMs);
      if (!cliCallSucceeded(call)) {
        return {
          ok: false,
          error: call.reply?.error ?? 'task status failed',
          receipt: call.reply,
        };
      }
      const task = call.reply.data?.tasks?.find(entry => entry.taskId === taskId);
      return {
        ok: true,
        resolved: Boolean(task) &&
          ['ready', 'stored'].includes(task.status) &&
          !task.blockedBy,
        status: task?.status ?? 'missing',
        receipt: call.reply,
      };
    }
    if (step.action === 'inspect') {
      const receipts = [];
      const inspectionOperations = [];
      for (const operationId of step.operationIds) {
        const record = verdicts.find(candidate =>
          candidate.evidence?.taskId === taskId &&
          candidate.evidence?.operationId === operationId);
        const kind = record?.evidence?.kind;
        if (kind !== 'file' && kind !== 'transfer') {
          return {
            ok: false,
            error: `no inspection path for ${kind ?? 'unknown'} operation ${operationId}`,
          };
        }
        let call;
        let invocationError;
        try {
          call = await invoke(
            inspectArguments({ taskId, operationId, kind }),
            timeoutMs,
          );
        } catch (error) {
          invocationError = error;
        }
        receipts.push(call?.reply ?? null);
        const verdict = classifyInspectionOperation(evidenceFromCall({
          taskId,
          operationId,
          kind,
          call,
          invocationError,
        }));
        const inspectionOperation = {
          scenario: 'cleanup_inspect',
          taskId,
          operationId,
          expectedTransport: 'either',
          ...verdict,
          transportMatches: transportMatches(
            'either',
            verdict.evidence.transport.kind,
          ),
        };
        inspectionOperations.push(inspectionOperation);
        operations.push(inspectionOperation);
        if (invocationError ||
            !cliCallSucceeded(call) ||
            verdict.verdict !== VERDICT.TERMINAL) {
          return {
            ok: true,
            resolved: false,
            status: call?.reply?.error?.code ??
              verdict.reason ??
              'inspection_failed',
            receipts,
            operations: inspectionOperations,
          };
        }
      }
      let transportProbe = null;
      if (inspectionOperations.some(record => record.transportMatches !== true)) {
        transportProbe = { ok: false, probed: true, taskId, applied: 0 };
        let statusCall;
        let statusError;
        try {
          statusCall = await invoke(statusArguments(taskId), timeoutMs);
        } catch (error) {
          statusError = error;
        }
        const task = cliCallSucceeded(statusCall)
          ? statusCall.reply.data?.tasks?.find(entry => entry.taskId === taskId)
          : null;
        if (task) {
          for (const record of inspectionOperations) {
            transportProbe.applied += applyTaskTransportEvidence([record], task);
          }
        }
        transportProbe.ok = Boolean(task);
        if (statusError) transportProbe.error = statusError.message;
        else if (!transportProbe.ok) {
          transportProbe.error = statusCall?.reply?.error ??
            'task status did not return the inspected task';
        }
      }
      const transportUnresolved = inspectionOperations.some(record =>
        record.transportMatches !== true);
      const resolved = !transportUnresolved &&
        receipts.length > 0 &&
        receipts.every(reply =>
          ['verified_applied', 'verified_not_applied'].includes(reply.data?.status));
      return {
        ok: true,
        resolved,
        status: transportUnresolved
          ? transportProbe?.error?.code ?? 'inspection_transport_unknown'
          : receipts.map(reply => reply.data?.status),
        receipts,
        operations: inspectionOperations,
        ...(transportProbe ? { transportProbe } : {}),
      };
    }
    return { ok: false, error: `unsupported cleanup action ${step.action}` };
  };
  const execution = await executeCleanupPlan(plan, actionAdapter);
  return { taskId, plan, ...execution, operations };
}

