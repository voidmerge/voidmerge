import type { Context } from "hono";

/**
 * An HTTP error carrying an explicit status code.
 *
 * Handlers throw these to produce the plain-text error bodies described by the
 * VoidMerge OpenAPI document. The status codes mirror the mapping used by the
 * Rust server:
 *
 * | Status | Meaning                  |
 * | ------ | ------------------------ |
 * | 400    | Invalid input/data       |
 * | 401    | Unauthorized (bad token) |
 * | 404    | Not found                |
 * | 409    | Conflict (retry)         |
 * | 413    | Payload too large        |
 * | 429    | Quota exceeded           |
 * | 500    | Internal server error    |
 */
export class HttpError extends Error {
  /**
   * The HTTP response status code.
   */
  readonly status: number;

  /**
   * Construct a new HTTP error.
   */
  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

/**
 * A 400 response: invalid input or invalid data.
 */
export function badRequest(message = "bad request"): HttpError {
  return new HttpError(400, message);
}

/**
 * A 401 response: missing or invalid sysadmin/ctxadmin token.
 */
export function unauthorized(message = "unauthorized"): HttpError {
  return new HttpError(401, message);
}

/**
 * A 404 response: the requested context, object, or resource was not found.
 */
export function notFound(message = "not found"): HttpError {
  return new HttpError(404, message);
}

/**
 * A 409 response: the operation conflicted with the current state; retry.
 */
export function conflict(message = "conflict"): HttpError {
  return new HttpError(409, message);
}

/**
 * A 413 response: the request payload exceeded the 10 MiB limit.
 */
export function payloadTooLarge(message = "payload too large"): HttpError {
  return new HttpError(413, message);
}

/**
 * A 429 response: a quota was exceeded.
 */
export function tooManyRequests(message = "too many requests"): HttpError {
  return new HttpError(429, message);
}

/**
 * A 500 response: an internal server error occurred.
 */
export function internalServerError(
  message = "internal server error",
): HttpError {
  return new HttpError(500, message);
}

/**
 * Placeholder response for a route whose implementation is still a stub.
 */
export function notImplemented(c: Context): Response {
  return c.text("Not Implemented", 501);
}
