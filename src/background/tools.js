/** @fileoverview User-defined tool endpoint execution with bounded I/O. @module tools */
import {
  formatToolRequestError,
  isValidHttpUrl,
  MAX_TOOL_ARGUMENTS_BYTES,
  normalizeToolHttpMethod,
} from '../utils/validation.js';
import { readBoundedResponseText } from '../utils/streamSafety.js';
export async function callUserDefinedEndpoint(endpointUrl, args, userDefinedMethod = 'GET') {
  if (!isValidHttpUrl(endpointUrl)) throw new Error('Tool endpoint URL must use http or https.');
  const normalizedMethod = normalizeToolHttpMethod(userDefinedMethod);
  if (normalizedMethod === null) throw new Error('Tool HTTP method is not supported.');
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 60000);
  try {
    if (!args || typeof args !== 'object' || Array.isArray(args))
      throw new Error('Tool arguments must be an object.');
    const serializedArgs = JSON.stringify(args);
    if (new TextEncoder().encode(serializedArgs).byteLength > MAX_TOOL_ARGUMENTS_BYTES)
      throw new Error('Tool arguments are too large.');
    const isEmptyArgs = Object.keys(args).length === 0;
    const method = normalizedMethod || (isEmptyArgs ? 'GET' : 'POST');
    const fetchOptions = {
      method,
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    };
    let finalUrl = endpointUrl;
    if (method === 'GET' && !isEmptyArgs) {
      const destination = new URL(finalUrl);
      const params = new URLSearchParams(destination.search);
      for (const [key, value] of Object.entries(args)) params.set(key, value);
      destination.search = params.toString();
      finalUrl = destination.toString();
    } else if (['POST', 'PUT', 'PATCH'].includes(method) && !isEmptyArgs) {
      fetchOptions.headers['Content-Type'] = 'application/json';
      fetchOptions.body = JSON.stringify(args);
    }
    const response = await fetch(finalUrl, fetchOptions);
    clearTimeout(timeoutId);
    if (!response.ok) {
      console.warn('Background: User tool request failed', { status: response.status });
      const httpError = new Error(formatToolRequestError(response.status));
      httpError.httpStatus = response.status;
      throw httpError;
    }
    const contentType = response.headers.get('content-type');
    const boundedBody = await readBoundedResponseText(response);
    if (!contentType || !contentType.includes('application/json')) return boundedBody;
    try {
      return JSON.parse(boundedBody);
    } catch (_) {
      return boundedBody;
    }
  } catch (error) {
    clearTimeout(timeoutId);
    if (error.name === 'AbortError') {
      console.warn('Background: User tool request timed out');
      throw new Error('User tool request timed out after 60 seconds.', { cause: error });
    }
    if (error.httpStatus) throw error;
    console.warn('Background: User tool request failed', { errorName: error.name || 'Error' });
    throw new Error(formatToolRequestError(), { cause: error });
  }
}
