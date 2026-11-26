import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {checkoutCompletionHandler, createHttpEventSink, createMemoryEventStore, createMemoryRateLimiter, deliverEvent, durableWebhookHandler} from '../runtime/index.mjs';
import {toWebRequest} from '../runtime/node.mjs';
import {vercelHandler} from '../runtime/vercel.mjs';
import {createMemoryEventReceiptStore} from '../src/durability.mjs';
import {fetchWithPolicy} from '../src/provider-utils.mjs';

function request(body, headers = {}) {
  return new Request('https://site.test/webhook', {method: 'POST', body, headers, duplex: 'half'});
}

function fixtureWebhook(body, signature = 'fixture-secret') {
  return request(body, {'x-kujo-mock-signature': signature});
}

test('durable webhook enforces request bytes and saves only a verified raw body', async () => {
  let cancelled = false;
  let emitted = false;
  const tooLong = new ReadableStream({
    pull(controller) {
      if (emitted) controller.close();
      else {
        emitted = true;
        controller.enqueue(new TextEncoder().encode('éaa'));
      }
    },
    cancel() { cancelled = true; }
  }, {highWaterMark: 0});
  const captures = [];
  const options = {
    provider: 'mock', secret: 'fixture-secret', archiveRaw: true,
    ingress: {claimAndEnqueue: async (event, {raw}) => {
      captures.push({event, raw});
      return {duplicate: false};
    }}
  };
  const rejected = await durableWebhookHandler(fixtureWebhook(tooLong), {...options, maxBodyBytes: 3});
  assert.equal(rejected.status, 413);
  assert.equal(cancelled, true);
  assert.equal(captures.length, 0);

  const raw = '{ "id":"evt_body", "type":"order.created", "data": {"description":"é"} }';
  assert.equal((await durableWebhookHandler(fixtureWebhook(raw, 'different-secret'), options)).status, 401);
  assert.equal(captures.length, 0);
  const accepted = await durableWebhookHandler(fixtureWebhook(raw), options);
  assert.equal(accepted.status, 202);
  assert.equal(captures[0].raw, raw);
});

test('completion rejects malformed JSON objects and matches media type parameters', async () => {
  const complete = (body, contentType) => checkoutCompletionHandler(
    request(body, {'content-type': contentType}), {provider: 'mock', config: {}});
  assert.equal((await complete('null', 'Application/JSON; charset=utf-8')).status, 400);
  assert.equal((await complete('{}', 'application/json-extra')).status, 415);
  assert.equal((await complete(`{"x":"${'é'.repeat(2100)}"}`, 'application/json')).status, 413);
});

test('durable webhook retries pending and failed enqueues before acknowledging', async () => {
  const started = Promise.withResolvers();
  const finishFirst = Promise.withResolvers();
  const receiptStore = createMemoryEventReceiptStore();
  let attempts = 0;
  const queue = {async enqueue() {
    attempts += 1;
    if (attempts === 1) {
      started.resolve();
      await finishFirst.promise;
    }
  }};
  const raw = '{"id":"evt_queued","type":"order.created","data":{}}';
  const invoke = () => durableWebhookHandler(fixtureWebhook(raw), {
    provider: 'mock', secret: 'fixture-secret', receiptStore, queue
  });
  const first = invoke();
  await started.promise;
  try {
    assert.equal((await invoke()).status, 503);
  } finally {
    finishFirst.reject(new Error('fixture queue unavailable'));
  }
  assert.equal((await first).status, 503);
  const released = await receiptStore.get('evt_queued');
  assert.equal(released.status, 'failed');
  assert.equal(released.last_error, 'Webhook enqueue failed');
  assert.equal((await invoke()).status, 202);
  assert.equal((await invoke()).status, 200);
  assert.equal(attempts, 2);
});

test('a sink duplicate completes the local event claim', async () => {
  const store = createMemoryEventStore();
  const event = {provider_event_id: 'fixture-id', provider: 'mock'};
  const sink = {enqueue: async () => ({duplicate: true})};
  assert.deepEqual(await deliverEvent(event, {store, sink}), {duplicate: true});
  assert.equal(await store.hasProcessed(event.provider_event_id), true);
});

test('provider timeout includes the response stream and preserves the caller signal', async () => {
  let cancelled = false;
  const pending = new ReadableStream({cancel() { cancelled = true; }}, {highWaterMark: 0});
  const controller = new AbortController();
  await assert.rejects(fetchWithPolicy('https://provider.test', {signal: controller.signal}, {
    timeoutMs: 100,
    fetch: async (_url, options) => {
      assert.equal(options.redirect, 'error');
      return new Response(pending);
    }
  }), /timed out/);
  assert.equal(cancelled, true);
  assert.equal(controller.signal.aborted, false);

  const bodyTooLarge = new Response('éaa');
  await assert.rejects(fetchWithPolicy('https://provider.test', {}, {
    maxResponseBytes: 3, fetch: async () => bodyTooLarge
  }), error => error.code === 'body_too_large');
  const abort = new AbortController();
  const response = fetchWithPolicy('https://provider.test', {signal: abort.signal}, {
    fetch: async () => new Response(new ReadableStream({}, {highWaterMark: 0}))
  });
  abort.abort(new Error('fixture cancelled'));
  await assert.rejects(response, /fixture cancelled/);
});

test('event delivery avoids redirecting and releases an unused response body', async () => {
  let cancelled = false;
  const sink = createHttpEventSink({
    url: 'https://sink.test/events',
    fetch: async (_url, options) => {
      assert.equal(options.redirect, 'error');
      return new Response(new ReadableStream({cancel() { cancelled = true; }}));
    }
  });
  await sink.deliver({id: 'fixture'});
  assert.equal(cancelled, true);
});

test('Node rejects incomplete bodies and Vercel responds at the configured byte limit', async () => {
  const incoming = () => Object.assign(new EventEmitter(), {method: 'POST', url: '/test', headers: {host: 'site.test'}, resume() {}});
  const request = incoming();
  const aborted = toWebRequest(request);
  request.emit('close');
  await assert.rejects(aborted, error => error.code === 'REQUEST_BODY_ABORTED');
  assert.equal(request.listenerCount('data') + request.listenerCount('end'), 0);

  const tooLarge = incoming();
  const response = {statusCode: 0, setHeader() {}, end(body) { this.body = String(body); }};
  const handled = vercelHandler(() => assert.fail('Handler received a body over the limit'), {maxBodyBytes: 3})(tooLarge, response);
  tooLarge.emit('data', Buffer.from('éaa'));
  await handled;
  assert.equal(response.statusCode, 413);
  assert.equal(JSON.parse(response.body).error, 'Request body too large');
  tooLarge.emit('error', new Error('fixture client disconnected while draining'));
  tooLarge.emit('close');
  assert.equal(tooLarge.listenerCount('error'), 0);
});

test('rate limiter preserves live counters at capacity and reclaims expired keys', async () => {
  let millis = 0;
  const limiter = createMemoryRateLimiter({limit: 2, windowMs: 1000, maxKeys: 2, now: () => millis});
  assert.equal((await limiter.check('one')).allowed, true);
  millis = 100;
  assert.equal((await limiter.check('two')).allowed, true);
  assert.deepEqual(await limiter.check('three'), {allowed: false, remaining: 0, retryAfter: 1});
  assert.equal((await limiter.check('one')).allowed, true);
  assert.equal((await limiter.check('one')).allowed, false);
  millis = 1000;
  assert.equal((await limiter.check('three')).allowed, true);
  assert.equal((await limiter.check('two')).remaining, 0);
  assert.equal((await limiter.check('one')).allowed, false);
});

test('a receipt processed by a faster worker remains processed', async () => {
  const receiptStore = createMemoryEventReceiptStore();
  const queue = {enqueue: event => receiptStore.markProcessed(event.provider_event_id)};
  const raw = '{"id":"evt_fast","type":"order.created","data":{}}';
  const invoke = () => durableWebhookHandler(fixtureWebhook(raw), {
    provider: 'mock', secret: 'fixture-secret', receiptStore, queue
  });
  assert.equal((await invoke()).status, 202);
  await receiptStore.release('evt_fast', new Error('late fixture failure'));
  assert.equal((await receiptStore.get('evt_fast')).status, 'processed');
  assert.equal((await invoke()).status, 200);
});
