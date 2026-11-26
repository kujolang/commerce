import {toWebRequest, sendWebResponse} from './node.mjs';

export const vercelHandler = (handler, {maxBodyBytes = 1048576} = {}) => async (request, response) => {
  let webRequest;
  try {
    webRequest = await toWebRequest(request, {origin: `https://${request.headers.host}`, maxBodyBytes});
  } catch (error) {
    if (error.code === 'REQUEST_BODY_TOO_LARGE') {
      return sendWebResponse(Response.json({error: 'Request body too large'}, {status: 413}), response);
    }
    if (error.code === 'REQUEST_BODY_ABORTED') return;
    throw error;
  }
  return sendWebResponse(await handler(webRequest), response);
};
