export const targets = new Set();
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function until(fn, predicate, label, timeout = 30000) {
  const deadline = Date.now() + timeout; let last;
  while (Date.now() < deadline) { last = await fn(); if (predicate(last)) return last; await sleep(80); }
  throw Error('Timeout ' + label + ': ' + JSON.stringify(last));
}
export async function connectTarget(port, url) {
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(target => target.url === url), Boolean, 'DevTools target');
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  let id = 0; const pending = new Map(); targets.add(socket);
  const rejectPending = () => { for (const command of pending.values()) { clearTimeout(command.timer); command.reject(Error('DevTools target closed')); } pending.clear(); };
  socket.addEventListener('close', () => { rejectPending(); targets.delete(socket); });
  socket.addEventListener('error', rejectPending);
  socket.addEventListener('message', event => {
    const value = JSON.parse(event.data), command = pending.get(value.id); if (!command) return;
    clearTimeout(command.timer); pending.delete(value.id);
    value.error ? command.reject(Error(JSON.stringify(value.error))) : command.resolve(value.result);
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    if (socket.readyState !== 1) { reject(Error('DevTools target closed')); return; }
    const n = ++id;
    const timer = setTimeout(() => { pending.delete(n); reject(Error('DevTools command timeout: ' + method)); }, 10000);
    pending.set(n, { resolve, reject, timer }); socket.send(JSON.stringify({ id: n, method, params }));
  });
  return { send, close: () => socket.close(), async evaluate(fn, arg) {
    const result = await send('Runtime.evaluate', { expression: '(' + fn.toString() + ')(' + JSON.stringify(arg) + ')', awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw Error(JSON.stringify(result.exceptionDetails)); return result.result.value;
  } };
}
