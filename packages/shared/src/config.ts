export const PROTOCOL_VERSION = 1;

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 41235;
export const DEFAULT_SERVER_URL = `http://${DEFAULT_HOST}:${DEFAULT_PORT}`;
export const DEFAULT_WS_PATH = "/ws";

export const DEFAULT_FIRST_TOKEN_TIMEOUT_MS = 30_000;
export const DEFAULT_TOTAL_TIMEOUT_MS = 180_000;
export const DEFAULT_SETTLE_MS = 700;
export const DEFAULT_MAX_QUEUE_LENGTH = 16;
export const DEFAULT_QUEUE_TIMEOUT_MS = 120_000;

export const HEARTBEAT_INTERVAL_MS = 20_000;
export const HELLO_TIMEOUT_MS = 5_000;
export const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;
export const MAX_DIAGNOSTIC_HTML_BYTES = 48 * 1024;
export const MAX_DIAGNOSTIC_FILES = 20;

export const GEMINI_APP_URL = "https://gemini.google.com/app";
