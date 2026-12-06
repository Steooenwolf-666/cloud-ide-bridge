import { connect } from 'node:net';

export async function requestWorker(socketPath, body, { timeoutMs = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let data = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      fn(value);
    };
    socket.setEncoding('utf8');
    socket.setTimeout(timeoutMs, () => {
      const error = new Error(`worker reply timed out after ${timeoutMs}ms`);
      error.code = 'worker_timeout';
      finish(reject, error);
    });
    socket.on('connect', () => socket.write(`${JSON.stringify(body)}\n`));
    socket.on('data', chunk => {
      data += chunk;
      const newline = data.indexOf('\n');
      if (newline === -1) return;
      try {
        finish(resolve, JSON.parse(data.slice(0, newline)));
      } catch {
        const error = new Error(`invalid worker reply: ${data.slice(0, 500)}`);
        error.code = 'invalid_worker_reply';
        finish(reject, error);
      }
    });
    socket.on('error', error => finish(reject, error));
    socket.on('end', () => {
      if (!settled) {
        const error = new Error('worker closed the socket without a reply');
        error.code = 'worker_disconnected';
        finish(reject, error);
      }
    });
  });
}
