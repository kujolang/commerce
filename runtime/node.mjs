function bodyError(code, message) {
  return Object.assign(new Error(message), {code});
}

function resumeLimitedBody(request) {
  const ignoreError = () => {};
  const cleanup = () => {
    request.removeListener('error', ignoreError);
    request.removeListener('end', cleanup);
    request.removeListener('close', cleanup);
  };
  request.on('error', ignoreError);
  request.once('end', cleanup);
  request.once('close', cleanup);
  request.resume?.();
}

async function readNodeBody(request, limit) {
  if (Number(request.headers?.['content-length'] || 0) > limit) {
    resumeLimitedBody(request);
    throw bodyError('REQUEST_BODY_TOO_LARGE', 'Request body too large');
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const cleanup = () => {
      request.removeListener('data', onData);
      request.removeListener('end', onEnd);
      request.removeListener('error', onStreamError);
      request.removeListener('close', onAbort);
    };
    const onError = error => {
      cleanup();
      reject(error);
    };
    const onAbort = () => onError(bodyError('REQUEST_BODY_ABORTED', 'Request body ended early'));
    const onStreamError = error => request.aborted ? onAbort() : onError(error);
    const onData = chunk => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > limit) {
        onError(bodyError('REQUEST_BODY_TOO_LARGE', 'Request body too large'));
        resumeLimitedBody(request);
      } else chunks.push(bytes);
    };
    const onEnd = () => {
      cleanup();
      resolve(Buffer.concat(chunks, size));
    };
    if (request.aborted || request.destroyed || request.readableEnded) {
      onAbort();
      return;
    }
    request.on('end', onEnd);
    request.on('error', onStreamError);
    request.on('close', onAbort);
    request.on('data', onData);
  });
}

export async function toWebRequest(request, {origin = 'http://localhost', maxBodyBytes = Infinity} = {}) {
  const limit = Number.isFinite(Number(maxBodyBytes)) ? Math.max(0, Number(maxBodyBytes)) : Infinity;
  const method = request.method;
  const body = ['GET', 'HEAD'].includes(method) ? undefined : await readNodeBody(request, limit);
  return new Request(new URL(request.url, origin), {method, headers: request.headers, body, duplex: body ? 'half' : undefined});
}

export async function sendWebResponse(response, nodeResponse) {
  nodeResponse.statusCode = response.status;
  response.headers.forEach((value, key) => nodeResponse.setHeader(key, value));
  nodeResponse.end(Buffer.from(await response.arrayBuffer()));
}
