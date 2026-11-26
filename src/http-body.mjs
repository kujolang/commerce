export function isJsonRequest(request) {
  return request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() === 'application/json';
}

function bodyTooLarge() {
  return Object.assign(new Error('body_too_large'), {code: 'body_too_large'});
}

export async function readBytes(message, maxBytes = 16384, signal = message.signal) {
  const limit = Number(maxBytes);
  if (!Number.isSafeInteger(limit) || limit < 0) throw new TypeError('Body limit must be a non-negative integer');
  signal?.throwIfAborted();
  if (Number(message.headers.get('content-length')) > limit) {
    if (message.body && !message.body.locked) void message.body.cancel().catch(() => {});
    throw bodyTooLarge();
  }
  if (!message.body) return new Uint8Array();

  const reader = message.body.getReader();
  const chunks = [];
  let size = 0;
  const cancel = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener('abort', cancel, {once: true});
  try {
    signal?.throwIfAborted();
    for (;;) {
      const {done, value} = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw bodyTooLarge();
      chunks.push(value);
    }
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }

  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function readText(message, maxBytes, signal) {
  return new TextDecoder('utf-8', {fatal: true}).decode(await readBytes(message, maxBytes, signal));
}
