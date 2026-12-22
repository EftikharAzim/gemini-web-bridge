import crypto from "node:crypto";
import type http from "node:http";

export function verifyRawToken(provided: string | undefined | null, expected: string): boolean {
  if (typeof provided !== "string" || provided.length === 0 || expected.length === 0) {
    return false;
  }
  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (providedBuf.length !== expectedBuf.length) {
    // Perform a dummy comparison to keep timing consistent on length mismatch.
    crypto.timingSafeEqual(expectedBuf, expectedBuf);
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

export function extractBearerToken(authorizationHeader: string | undefined): string | null {
  if (!authorizationHeader) {
    return null;
  }
  const match = authorizationHeader.match(/^Bearer\s+(.+)$/i);
  if (!match || !match[1]) {
    return null;
  }
  return match[1].trim();
}

export function verifyBearerToken(
  authorizationHeader: string | undefined,
  expected: string,
): boolean {
  const token = extractBearerToken(authorizationHeader);
  return verifyRawToken(token, expected);
}

export function verifyRequestToken(
  headers: http.IncomingHttpHeaders,
  expected: string,
  allowApiKeyHeader = false,
): boolean {
  if (verifyBearerToken(headers.authorization, expected)) {
    return true;
  }
  if (allowApiKeyHeader && typeof headers["x-api-key"] === "string") {
    return verifyRawToken(headers["x-api-key"].trim(), expected);
  }
  return false;
}
