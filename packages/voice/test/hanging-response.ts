/**
 * Model a transport that waits for cancellation after capturing the request body.
 * The read can yield past the abort. Prefer the adapter's original signal because
 * the temporary Request's dependent signal can be collected while waiting.
 */
export function hangingResponse(request: Request, init?: RequestInit): Promise<Response> {
  const signal = init?.signal ?? request.signal;
  return new Promise<Response>((_, reject) => {
    signal.throwIfAborted();
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}
