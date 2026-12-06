import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  buildFileCommand,
  parseFileResponse,
  REMOTE_PYTHON_CORE,
} from '../src/file-operations.mjs';
import { buildTransferCommand } from '../src/transfer-operations.mjs';

const hashPayload = payload => createHash('sha256').update(payload).digest('hex');

test('file response parsing reassembles wrapped control markers and payloads', () => {
  const operationId = 'f7f2d978-e1d3-4fe3-b4c8-5b7217a76d8a';
  const payload = Buffer.from(JSON.stringify({
    ok: true,
    data: { entries: [{ name: 'hello.txt', path: './hello.txt' }] },
  })).toString('base64');
  const chunks = payload.match(/.{1,17}/g);
  const output = [
    '__CIDE_FILE_START_f7f2d978-e1',
    'd3-4fe3-b4c8-5b7217a76d8a__',
    '__CIDE_FILE_CHUNK_f7f2d978-e1d',
    '3-4fe3-b4c8-5b7217',
    'a76d8a__',
    ...chunks.flatMap((chunk, index) => [
      chunk.slice(0, 9),
      chunk.slice(9),
      ...(index + 1 < chunks.length ? [
        '__CIDE_FILE_CHUNK_f7f',
        '2d978-e1d3-4fe3-b4c8-5b7217a76d8a__',
      ] : []),
    ]),
    '__CIDE_FILE_END_f7f2d978-e1d3',
    '-4fe3-b4c8-5b7217a76d8a__ ' + hashPayload(payload).slice(0, 23),
    hashPayload(payload).slice(23),
  ].join('\n');

  assert.deepEqual(parseFileResponse(output, operationId), {
    ok: true,
    data: { entries: [{ name: 'hello.txt', path: './hello.txt' }] },
  });
});

test('file response parsing recovers when the start marker scrolled out of the terminal', () => {
  const operationId = 'rolled-response';
  const payload = Buffer.from(JSON.stringify({ ok: true, data: { value: 1 } }))
    .toString('base64');
  const output = [
    '$ command echo',
    `__CIDE_FILE_CHUNK_${operationId}__ ${payload.slice(0, 9)}`,
    payload.slice(9),
    `__CIDE_FILE_END_${operationId}__ ${hashPayload(payload)}`,
  ].join('\n');
  assert.deepEqual(parseFileResponse(output, operationId), {
    ok: true,
    data: { value: 1 },
  });
});

test('file response parsing refuses a missing chunk even if the JSON still parses', () => {
  const operationId = 'missing-chunk';
  const payload = Buffer.from(JSON.stringify({ ok: true, data: { text: 'a'.repeat(400) } }))
    .toString('base64');
  const chunks = payload.match(/.{1,48}/g);
  const output = [
    `__CIDE_FILE_START_${operationId}__`,
    ...chunks.filter((_, index) => index !== 2)
      .map(chunk => `__CIDE_FILE_CHUNK_${operationId}__ ${chunk}`),
    `__CIDE_FILE_END_${operationId}__ ${hashPayload(payload)}`,
  ].join('\n');
  assert.equal(parseFileResponse(output, operationId), null);
});

test('file and transfer xterm protocols share the safety and receipt core', () => {
  const operationId = 'shared-core';
  const fileCommand = buildFileCommand({
    operationId,
    root: '/cloud/alpha',
    action: 'stat',
    path: 'file.txt',
  });
  const transferCommand = buildTransferCommand({
    operationId,
    root: '/cloud/alpha',
    action: 'inspect',
    files: ['file.txt'],
  });

  for (const command of [fileCommand, transferCommand]) {
    assert.equal(command.split(REMOTE_PYTHON_CORE).length, 2);
    assert.equal(command.split('def requested_path(root, value):').length, 2);
    assert.equal(command.split('def chunked_emit(request, payload):').length, 2);
  }
});
