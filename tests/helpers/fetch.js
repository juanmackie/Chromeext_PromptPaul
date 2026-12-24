/** Shared fetch response doubles for streaming provider tests. */
export function textResponse(body, { ok = true, status = 200 } = {}) {
  return { ok, status, text: async () => body };
}
export function fetchStreamResponse(chunks, { ok = true, status = 200 } = {}) {
  let delivered = false;
  const values = chunks.map((chunk) => new TextEncoder().encode(chunk));
  return {
    ok,
    status,
    body: {
      getReader: () => ({
        read: async () => {
          if (delivered || values.length === 0) return { done: true };
          delivered = true;
          return { done: false, value: values.length === 1 ? values[0] : concat(values) };
        },
      }),
    },
  };
}
function concat(values) {
  const total = values.reduce((sum, value) => sum + value.length, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const value of values) {
    merged.set(value, offset);
    offset += value.length;
  }
  return merged;
}
export function sseFetchResponse(payload, options = {}) {
  return fetchStreamResponse([`data: ${JSON.stringify(payload)}\n\n`], options);
}
export function sseEventsFetchResponse(events, options = {}) {
  return fetchStreamResponse(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`),
    options
  );
}
export function openAiStreamResponse(content, { usage, finishReason = 'stop' } = {}) {
  const payload = {
    choices: [{ delta: { content }, finish_reason: finishReason }],
    ...(usage ? { usage } : {}),
  };
  return sseFetchResponse(payload);
}
export function failingFetchStream() {
  return {
    ok: true,
    status: 200,
    body: {
      getReader: () => ({
        read: async () => {
          throw new Error('socket closed');
        },
      }),
    },
  };
}
