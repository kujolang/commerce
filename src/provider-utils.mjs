import {readBytes} from './http-body.mjs';

export const HTTP_PROTOCOLS = new Set(['https:', 'http:']);
export const safeUrl = (value, { allowHttp = false } = {}) => {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) throw new Error();
    if (url.username || url.password) throw new Error();
    return url.toString();
  } catch { throw new Error('Provider returned an unsafe URL'); }
};

export const publicFields = (value, fields) => Object.fromEntries(fields.filter(key => value?.[key] !== undefined).map(key => [key, value[key]]));

export async function fetchWithPolicy(url, options = {}, policy = {}) {
  const request = policy.fetch || globalThis.fetch;
  const timeoutMs = Math.max(100, Math.min(30000, Number(policy.timeoutMs) || 10000));
  const controller = new AbortController();
  const sourceSignal = options.signal;
  const propagateAbort = () => controller.abort(sourceSignal.reason);
  sourceSignal?.throwIfAborted();
  sourceSignal?.addEventListener('abort', propagateAbort, {once: true});
  const interrupted = new Promise((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {once: true});
  });
  const timer = setTimeout(() => controller.abort(new Error('Provider request timed out')), timeoutMs);
  try {
    return await Promise.race([interrupted, (async () => {
      const response = await request(url, {...options, redirect: options.redirect ?? 'error', signal: controller.signal});
      if (policy.discardResponseBody) {
        if (response.body) void response.body.cancel().catch(() => {});
        return response;
      }
      if (!response.body) return response;
      const bytes = await readBytes(response, policy.maxResponseBytes ?? 1048576, controller.signal);
      return new Response(bytes, {status: response.status, statusText: response.statusText, headers: response.headers});
    })()]);
  } finally {
    clearTimeout(timer);
    sourceSignal?.removeEventListener('abort', propagateAbort);
  }
}

export const form = entries => {
  const value = new URLSearchParams();
  for (const [key, item] of entries) value.append(key, String(item));
  return value;
};

export const addIf = (entries, key, value) => {
  if (value !== undefined && value !== null && value !== '') entries.push([key, value]);
};

export async function hmacSha256(secret, value, encoding = 'hex') {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value)));
  if (encoding === 'base64') return btoa(String.fromCharCode(...bytes));
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export function timingSafeEqual(left, right) {
  const a = String(left || ''), b = String(right || '');
  if (a.length !== b.length) return false;
  let result = 0;
  for (let index = 0; index < a.length; index += 1) result |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return result === 0;
}

export function providerError(response, fallback) {
  const requestId = response.headers.get('request-id') || response.headers.get('paypal-debug-id') || response.headers.get('x-request-id') || response.headers.get('x-square-request-id');
  const error = new Error(fallback);
  if (requestId) error.requestId = requestId;
  error.status = response.status;
  return error;
}

export const checkoutResult = (url, extra = {}) => ({ checkout_url: safeUrl(url), ...extra });
