import { providerFor } from '../src/providers.mjs';
import { executeProviderOperation } from '../src/idempotency.mjs';
import { isJsonRequest, readText } from '../src/http-body.mjs';
import { fetchWithPolicy } from '../src/provider-utils.mjs';

const json=(body,status=200,headers={})=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store',...headers}});
const error=(message,status=400,headers={})=>json({error:message},status,headers);
const cors=(origin,config)=>origin&&(!config.allowed_origins?.length||config.allowed_origins.includes(origin))?{'access-control-allow-origin':origin,'vary':'origin'}:{};

function bodyError(failure, message, headers = {}) {
  return failure.code === 'body_too_large' ? error('Request body too large', 413, headers) : error(message, 400, headers);
}

export async function createCheckout(provider,items,config,env={},context={}){return providerFor(provider).createCheckout(items,config,env,context);}
export async function completeCheckout(provider,reference,config,env={},context={}){return providerFor(provider).completeCheckout(reference,config,env,context);}
export async function getCustomerPortal(provider,config,env={},context={}){return providerFor(provider).createCustomerPortal(config,env,context);}
export async function createSubscription(provider,item,config,env={},context={}){const adapter=providerFor(provider);if(!adapter.capabilities.subscriptions||typeof adapter.createSubscription!=='function')throw new Error(`${provider} does not implement direct subscription enrollment`);return adapter.createSubscription(item,config,env,context);}
export function normalizeEvent(provider,input){return providerFor(provider).normalizeWebhookEvent(input);}
export async function verifyStripe(raw,signature,secret,tolerance=300){return providerFor('stripe').verifyWebhook({raw,request:new Request('https://local.test',{headers:{'stripe-signature':signature}}),secret,tolerance});}
export async function verifyPolar(raw,headers,secret,tolerance=300){return providerFor('polar').verifyWebhook({raw,request:new Request('https://local.test',{headers}),secret,tolerance});}

function requestContext(config,context={}){return{...context,timeoutMs:config.runtime?.timeout_ms||config.timeout_ms||10000};}

function clientKey(request){return request.headers.get('cf-connecting-ip')||request.headers.get('x-real-ip')||'anonymous';}
async function rateLimit(request,options,scope){
  if(!options.rateLimiter)return null;
  const key=await (options.rateLimitKey?.(request,scope)||clientKey(request));
  const result=await options.rateLimiter.check(`${scope}:${key}`);
  if(result.allowed)return null;
  return error('Too many requests',429,{'retry-after':String(Math.max(1,result.retryAfter||1))});
}

export function createMemoryRateLimiter({limit = 10, windowMs = 60000, maxKeys = 10000, now = Date.now} = {}) {
  if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(windowMs) || windowMs < 1 ||
      !Number.isSafeInteger(maxKeys) || maxKeys < 1) {
    throw new Error('Rate limiter requires positive integer limit, windowMs and maxKeys');
  }
  const windows = new Map();
  return Object.freeze({
    async check(key) {
      const time = now();
      const current = windows.get(key);
      if (current && time < current.resetAt) {
        current.count += 1;
        return {allowed: current.count <= limit, remaining: Math.max(0, limit - current.count),
          retryAfter: Math.ceil((current.resetAt - time) / 1000)};
      }

      // New windows all have the same lifetime. Reinsert a renewed key so
      // the oldest active window stays at the front of the map.
      for (const [oldKey, oldWindow] of windows) {
        if (oldWindow.resetAt > time) break;
        windows.delete(oldKey);
      }
      if (!current && windows.size >= maxKeys) {
        const oldest = windows.values().next().value;
        return {allowed: false, remaining: 0, retryAfter: Math.ceil((oldest.resetAt - time) / 1000)};
      }
      windows.delete(key);
      windows.set(key, {count: 1, resetAt: time + windowMs});
      return {allowed: true, remaining: limit - 1, retryAfter: 0};
    },
    clear() { windows.clear(); }
  });
}

function productsForCart(products, items) {
  const remaining = new Set(items.map(item => item?.sku));
  const found = new Map();
  for (const product of products) {
    if (remaining.delete(product.sku)) found.set(product.sku, product);
    if (!remaining.size) break;
  }
  return found;
}

export async function checkoutHandler(request,{catalog,config,env={},fetch:requestFetch,onDiagnostic,rateLimiter,rateLimitKey}={}){
  const origin=request.headers.get('origin'),responseCors=cors(origin,config||{});
  if(request.method==='OPTIONS')return new Response(null,{status:204,headers:{...responseCors,'access-control-allow-methods':'POST, OPTIONS','access-control-allow-headers':'content-type'}});
  if(request.method!=='POST')return error('Method not allowed',405,responseCors);
  if(!isJsonRequest(request))return error('Content-Type must be application/json',415,responseCors);
  if(config.allowed_origins?.length&&origin&&!config.allowed_origins.includes(origin))return error('Origin not allowed',403);
  const limited=await rateLimit(request,{rateLimiter,rateLimitKey},'checkout');if(limited)return limited;
  let input;
  try { input = JSON.parse(await readText(request, 16384)); }
  catch (failure) { return bodyError(failure, 'Malformed JSON', responseCors); }
  if(!input||typeof input!=='object'||Array.isArray(input)||!Array.isArray(input.items)||!input.items.length||input.items.length>50)return error('items must be a non-empty array with at most 50 entries',400,responseCors);
  const attempt=input.checkout_attempt===undefined?'':String(input.checkout_attempt);if(attempt&&!/^[A-Za-z0-9_-]{1,128}$/.test(attempt))return error('Invalid checkout_attempt',400,responseCors);
  let adapter;try{adapter=providerFor(catalog.provider);}catch{return error('Configured provider is unavailable',503,responseCors);}
  if(input.items.length>1&&!adapter.capabilities.multi_item_checkout)return error(`${catalog.provider} supports one product per checkout`,400,responseCors);
  const trusted=[],seen=new Set();
  const canIndexCart = input.items.length > 1 && input.items.every(item => typeof item?.sku === 'string' && item.sku);
  const cartProducts = canIndexCart ? productsForCart(catalog.products, input.items) : null;
  for(const item of input.items){
    if(!item||typeof item.sku!=='string'||!item.sku)return error('Each item requires a SKU',400,responseCors);
    if(seen.has(item.sku))return error(`Duplicate SKU in request: ${item.sku}`,400,responseCors);seen.add(item.sku);
    const product = cartProducts ? cartProducts.get(item.sku) : catalog.products.find(value => value.sku === item.sku);
    const quantity = Number(item.quantity);
    if(!product)return error(`Unknown SKU: ${item.sku}`,400,responseCors);if(product.availability!=='available'||product.cart?.enabled===false)return error(`Unavailable SKU: ${item.sku}`,400,responseCors);
    if(!Number.isInteger(quantity)||quantity<(product.cart?.min||1)||quantity>(product.cart?.max||99))return error(`Invalid quantity for ${item.sku}`,400,responseCors);
    if(quantity!==1&&!adapter.capabilities.quantity)return error(`${catalog.provider} does not support quantity`,400,responseCors);
    trusted.push({...product,quantity,provider:product.provider});
  }
  const providerConfig={...(config.checkout||{}),...(config.providers?.[catalog.provider]||{})};
  try{return json(await adapter.createCheckout(trusted,providerConfig,env,requestContext(config,{checkoutAttempt:attempt,fetch:requestFetch})),200,responseCors);}
  catch(providerFailure){onDiagnostic?.({operation:'checkout',provider:catalog.provider,status:providerFailure.status||null,requestId:providerFailure.requestId||null,code:'provider_request_failed'});return error('Checkout could not be created',502,responseCors);}
}

export async function checkoutCompletionHandler(request,{provider,config,env={},fetch:requestFetch,onDiagnostic,rateLimiter,rateLimitKey}={}){
  if(request.method!=='POST')return error('Method not allowed',405);if(!isJsonRequest(request))return error('Content-Type must be application/json',415);
  const limited=await rateLimit(request,{rateLimiter,rateLimitKey},'checkout-completion');if(limited)return limited;
  let input;
  try { input = JSON.parse(await readText(request, 4096)); }
  catch (failure) { return bodyError(failure, 'Malformed JSON'); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return error('Malformed JSON');
  const reference=String(input.provider_reference||'');if(!reference)return error('provider_reference is required');
  try{return json(await providerFor(provider).completeCheckout(reference,config.providers?.[provider]||config,env,requestContext(config,{fetch:requestFetch,checkoutAttempt:String(input.checkout_attempt||'')})),200);}
  catch(failure){onDiagnostic?.({operation:'checkout_completion',provider,status:failure.status||null,requestId:failure.requestId||null,code:'provider_request_failed'});return error('Checkout could not be completed',502);}
}

export async function customerPortalHandler(request,{provider,config,env={},fetch:requestFetch,resolveCustomer,onDiagnostic,rateLimiter,rateLimitKey}={}){
  if(request.method!=='POST')return error('Method not allowed',405);
  if(typeof resolveCustomer!=='function')return error('Customer portal authentication is not configured',503);
  const limited=await rateLimit(request,{rateLimiter,rateLimitKey},'customer-portal');if(limited)return limited;
  let customer;try{customer=await resolveCustomer(request);}catch{return error('Customer authentication failed',401);}
  if(!customer)return error('Customer authentication required',401);
  try{return json(await providerFor(provider).createCustomerPortal(config.providers?.[provider]||config,env,requestContext(config,{fetch:requestFetch,...customer})),200);}
  catch(failure){onDiagnostic?.({operation:'customer_portal',provider,status:failure.status||null,requestId:failure.requestId||null,code:'provider_request_failed'});return error('Customer portal could not be created',502);}
}

export async function subscriptionHandler(request,{catalog,config,env={},fetch:requestFetch,resolveSubscriptionContext,idempotencyStore,onDiagnostic,rateLimiter,rateLimitKey}={}){
  if(request.method!=='POST')return error('Method not allowed',405);if(!isJsonRequest(request))return error('Content-Type must be application/json',415);
  const limited=await rateLimit(request,{rateLimiter,rateLimitKey},'subscription');if(limited)return limited;
  let input;
  try { input = JSON.parse(await readText(request, 16384)); }
  catch (failure) { return bodyError(failure, 'Malformed JSON'); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return error('Malformed JSON');
  const operationId=String(input.operation_id||''),sku=String(input.sku||'');if(!/^[A-Za-z0-9_-]{1,128}$/.test(operationId)||!sku)return error('operation_id and sku are required');
  const adapter=providerFor(catalog.provider),product=catalog.products.find(value=>value.sku===sku);if(!adapter.capabilities.subscriptions||typeof adapter.createSubscription!=='function')return error('Configured provider does not support direct subscription enrollment',400);if(!product||product.type!=='subscription'||product.availability!=='available')return error('Unknown or unavailable subscription SKU',400);
  if(typeof resolveSubscriptionContext!=='function')return error('Subscription authentication is not configured',503);let trusted;try{trusted=await resolveSubscriptionContext(request,{operation_id:operationId,sku});}catch{return error('Subscription authentication failed',401);}if(!trusted?.customerId||!trusted?.consent)return error('Authenticated customer and consent evidence are required',400);
  const providerConfig={...(config.checkout||{}),...(config.providers?.[catalog.provider]||{})};
  // Bind server-authorized effect parameters, not browser claims or secrets.
  // Legacy rows without this binding fail closed; do not silently reinterpret them.
  const spec={operation_id:operationId,type:'subscription.create',intent:{
    provider:catalog.provider,sku,offer_revision:product.offer_revision||null,customer_reference:trusted.customerReference||null,
    execution:{api_base:providerConfig.api_base||'https://connect.squareupsandbox.com',location_id:providerConfig.location_id||null,
      connection_id:trusted.connectionId||null,customer_id:trusted.customerId,card_id:trusted.cardId||null,
      start_date:trusted.startDate||null,provider_mapping:product.provider,source_name:providerConfig.source_name||'Commerce Integration'}
  }};
  try{const result=await executeProviderOperation(spec,{store:idempotencyStore,mutate:idempotencyKey=>adapter.createSubscription({...product,quantity:1,provider:product.provider},providerConfig,env,requestContext(config,{...trusted,idempotencyKey,fetch:requestFetch})),recover:adapter.recoverSubscription?record=>adapter.recoverSubscription(record,providerConfig,env,requestContext(config,{...trusted,fetch:requestFetch})):undefined});return json(result,201);}
  catch(failure){onDiagnostic?.({operation:'subscription_create',provider:catalog.provider,requestId:failure.requestId||null,code:failure.code||'provider_request_failed'});return error('Subscription could not be created',502);}
}

export function createMemoryEventStore(){
  const processed=new Set(),inFlight=new Set();
  return Object.freeze({
    async hasProcessed(id){return processed.has(id);},
    async claim(id){if(processed.has(id)||inFlight.has(id))return false;inFlight.add(id);return true;},
    async markProcessed(id){inFlight.delete(id);processed.add(id);},
    async release(id){inFlight.delete(id);}
  });
}

export function createHttpEventSink({url, headers = {}, fetch: requestFetch = globalThis.fetch, timeoutMs = 5000} = {}) {
  const target = new URL(url);
  if (target.protocol !== 'https:' || target.username || target.password) {
    throw new Error('HTTP event sink requires an HTTPS URL without credentials');
  }
  return Object.freeze({async deliver(event) {
    const response = await fetchWithPolicy(target, {
      method: 'POST', headers: {'content-type': 'application/json', ...headers}, body: JSON.stringify(event)
    }, {fetch: requestFetch, timeoutMs, discardResponseBody: true});
    if (!response.ok) throw new Error(`Event sink returned HTTP ${response.status}`);
  }});
}

export async function deliverEvent(event,{store,sink,onDiagnostic,raw}={}){
  if(!event.provider_event_id)throw new Error('Verified webhook is missing a provider event ID');
  let claimed=true;
  if(store?.claim)claimed=await store.claim(event.provider_event_id);else if(store?.hasProcessed)claimed=!(await store.hasProcessed(event.provider_event_id));
  if(!claimed)return{duplicate:true};
  try {
    let delivery;
    if (sink?.enqueue) delivery = raw === undefined ? await sink.enqueue(event) : await sink.enqueue(event, {raw});
    else if (sink?.deliver) delivery = await sink.deliver(event);
    else if (typeof sink === 'function') delivery = await sink(event);
    await store?.markProcessed?.(event.provider_event_id);
    return {duplicate: Boolean(delivery?.duplicate)};
  } catch(deliveryFailure) {
    await store?.release?.(event.provider_event_id);
    onDiagnostic?.({operation:'webhook_delivery',provider:event.provider,eventId:event.provider_event_id,code:'delivery_failed'});
    throw deliveryFailure;
  }
}

export async function webhookHandler(request,{provider,secret,config={},env={},store,sink,executionContext,onDiagnostic,fetch:requestFetch,maxBodyBytes=1048576,archiveRaw=false}={}){
  if(request.method!=='POST')return error('Method not allowed',405);
  let adapter;try{adapter=providerFor(provider);}catch{return error('Webhook provider is not configured',503);}
  if(!adapter.capabilities.webhooks)return error('Provider does not support webhooks',404);
  if(adapter.validateWebhookConfig({secret,config,env}).length)return error('Webhook endpoint is not configured',503);
  let raw;
  try { raw = await readText(request, maxBodyBytes); }
  catch (failure) { return bodyError(failure, 'Malformed webhook payload'); }
  let valid=false;try{valid=await adapter.verifyWebhook({raw,request,secret,config,env,context:requestContext(config,{fetch:requestFetch})});}catch{valid=false;}
  if(!valid)return error('Invalid webhook signature',401);
  let payload;try{payload=JSON.parse(raw);}catch{return error('Malformed webhook payload');}
  const normalized=adapter.normalizeWebhookEvent(payload);
  const delivery=deliverEvent(normalized,{store,sink,onDiagnostic,raw:archiveRaw?raw:undefined});
  if(executionContext?.waitUntil){executionContext.waitUntil(delivery);return json({accepted:true,event:normalized},202);}
  try{const result=await delivery;return json({accepted:true,duplicate:result.duplicate,event:normalized},result.duplicate?200:202);}
  catch{return error('Verified event could not be delivered',503);}
}

export async function durableWebhookHandler(request,{ingress,receiptStore,queue,archiveRaw=false,...options}={}){
  if(!ingress&&(!receiptStore||!queue))throw new Error('durable webhook handling requires atomic ingress or receiptStore and queue');
  const sink = {async enqueue(event, {raw} = {}) {
    if (ingress) return ingress.claimAndEnqueue(event, {raw});
    const eventId = event.provider_event_id;
    const claim = await receiptStore.claim(event, {raw});
    if (!claim.claimed) {
      const existing = claim.receipt ?? await receiptStore.get?.(eventId);
      if (existing?.status === 'claimed') throw new Error('Webhook enqueue is still pending');
      return {duplicate: true};
    }
    try {
      await queue.enqueue(event);
    } catch (failure) {
      await receiptStore.release?.(eventId, new Error('Webhook enqueue failed'));
      throw failure;
    }
    await receiptStore.markQueued(eventId);
    return {duplicate: false};
  }};
  return webhookHandler(request,{...options,executionContext:undefined,store:undefined,sink,archiveRaw});
}

export function createRuntimeHandlers(options){return Object.freeze({checkout:request=>checkoutHandler(request,options),subscription:request=>subscriptionHandler(request,options),completion:request=>checkoutCompletionHandler(request,options),portal:request=>customerPortalHandler(request,options),webhook:request=>webhookHandler(request,options),durableWebhook:request=>durableWebhookHandler(request,options)});}
