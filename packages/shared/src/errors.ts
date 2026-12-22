export type BridgeErrorCode =
  | "INVALID_REQUEST"
  | "UNAUTHORIZED"
  | "AUTH_REQUIRED"
  | "CHALLENGE_REQUIRED"
  | "RATE_LIMITED"
  | "FIRST_TOKEN_TIMEOUT"
  | "GENERATION_TIMEOUT"
  | "SELECTOR_BROKEN"
  | "EXTENSION_DISCONNECTED"
  | "TAB_CLOSED"
  | "GENERATION_ABORTED"
  | "MODEL_NOT_FOUND"
  | "INTERNAL_ERROR";

export const ERROR_HTTP_STATUS: Record<BridgeErrorCode, number> = {
  INVALID_REQUEST: 400,
  UNAUTHORIZED: 401,
  AUTH_REQUIRED: 401,
  CHALLENGE_REQUIRED: 403,
  RATE_LIMITED: 429,
  FIRST_TOKEN_TIMEOUT: 408,
  GENERATION_TIMEOUT: 408,
  SELECTOR_BROKEN: 502,
  EXTENSION_DISCONNECTED: 503,
  TAB_CLOSED: 503,
  GENERATION_ABORTED: 499,
  MODEL_NOT_FOUND: 400,
  INTERNAL_ERROR: 500,
};

export const ERROR_EXIT_CODE: Record<BridgeErrorCode, number> = {
  INVALID_REQUEST: 2,
  UNAUTHORIZED: 3,
  AUTH_REQUIRED: 4,
  CHALLENGE_REQUIRED: 5,
  RATE_LIMITED: 6,
  FIRST_TOKEN_TIMEOUT: 7,
  GENERATION_TIMEOUT: 8,
  SELECTOR_BROKEN: 9,
  EXTENSION_DISCONNECTED: 10,
  TAB_CLOSED: 11,
  GENERATION_ABORTED: 12,
  MODEL_NOT_FOUND: 13,
  INTERNAL_ERROR: 1,
};

export const ERROR_DEFAULT_HINT: Record<BridgeErrorCode, string> = {
  INVALID_REQUEST: "Check the request arguments or payload and try again.",
  UNAUTHORIZED: "Ensure the bridge token matches between the server, CLI, and Chrome extension popup.",
  AUTH_REQUIRED: "Open Chrome, sign in manually at https://gemini.google.com, then retry.",
  CHALLENGE_REQUIRED:
    "Open Chrome and complete the verification/CAPTCHA challenge manually, then retry.",
  RATE_LIMITED: "Gemini reported a rate or quota limit. Wait before retrying.",
  FIRST_TOKEN_TIMEOUT:
    "Gemini did not start responding before the first-token timeout. Run `gemini-web doctor` to inspect UI state.",
  GENERATION_TIMEOUT:
    "Gemini started responding but did not finish before the timeout. Try increasing --timeout.",
  SELECTOR_BROKEN:
    "A required Gemini DOM selector was not found. Inspect the diagnostic snapshot and update packages/extension/src/selectors.ts.",
  EXTENSION_DISCONNECTED:
    "The Chrome extension is not connected to the bridge server. Open Chrome and verify the extension popup shows Connected.",
  TAB_CLOSED: "The managed Gemini tab was closed while running the prompt. Retry the command.",
  GENERATION_ABORTED: "The prompt was cancelled before completion.",
  MODEL_NOT_FOUND:
    "Run `gemini-web models` to list available models in your Gemini account.",
  INTERNAL_ERROR: "Check the bridge server logs for details.",
};

export const ERROR_RETRYABLE: Record<BridgeErrorCode, boolean> = {
  INVALID_REQUEST: false,
  UNAUTHORIZED: false,
  AUTH_REQUIRED: false,
  CHALLENGE_REQUIRED: false,
  RATE_LIMITED: true,
  FIRST_TOKEN_TIMEOUT: true,
  GENERATION_TIMEOUT: true,
  SELECTOR_BROKEN: false,
  EXTENSION_DISCONNECTED: true,
  TAB_CLOSED: true,
  GENERATION_ABORTED: false,
  MODEL_NOT_FOUND: false,
  INTERNAL_ERROR: false,
};

export const ERROR_REQUIRES_HUMAN_ACTION: Record<BridgeErrorCode, boolean> = {
  INVALID_REQUEST: false,
  UNAUTHORIZED: true,
  AUTH_REQUIRED: true,
  CHALLENGE_REQUIRED: true,
  RATE_LIMITED: false,
  FIRST_TOKEN_TIMEOUT: false,
  GENERATION_TIMEOUT: false,
  SELECTOR_BROKEN: true,
  EXTENSION_DISCONNECTED: true,
  TAB_CLOSED: false,
  GENERATION_ABORTED: false,
  MODEL_NOT_FOUND: false,
  INTERNAL_ERROR: false,
};

export interface SerializedBridgeError {
  code: BridgeErrorCode;
  message: string;
  hint?: string;
  retryable?: boolean;
  requiresHumanAction?: boolean;
  details?: Record<string, unknown>;
  diagnosticPath?: string;
  requestId?: string;
}

const VALID_ERROR_CODES = new Set<string>(Object.keys(ERROR_HTTP_STATUS));

export function isBridgeErrorCode(value: unknown): value is BridgeErrorCode {
  return typeof value === "string" && VALID_ERROR_CODES.has(value);
}

export class BridgeError extends Error {
  readonly code: BridgeErrorCode;
  readonly hint: string;
  readonly retryable: boolean;
  readonly requiresHumanAction: boolean;
  readonly details?: Record<string, unknown>;
  readonly diagnosticPath?: string;
  readonly requestId?: string;

  constructor(
    code: BridgeErrorCode,
    message: string,
    options: {
      hint?: string;
      retryable?: boolean;
      requiresHumanAction?: boolean;
      details?: Record<string, unknown>;
      diagnosticPath?: string;
      requestId?: string;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "BridgeError";
    this.code = code;
    this.hint = options.hint ?? ERROR_DEFAULT_HINT[code];
    this.retryable = options.retryable ?? ERROR_RETRYABLE[code];
    this.requiresHumanAction = options.requiresHumanAction ?? ERROR_REQUIRES_HUMAN_ACTION[code];
    this.details = options.details;
    this.diagnosticPath = options.diagnosticPath;
    this.requestId = options.requestId;
  }

  get httpStatus(): number {
    return ERROR_HTTP_STATUS[this.code];
  }

  get exitCode(): number {
    return ERROR_EXIT_CODE[this.code];
  }

  toJSON(): SerializedBridgeError {
    const serialized: SerializedBridgeError = {
      code: this.code,
      message: this.message,
      hint: this.hint,
      retryable: this.retryable,
      requiresHumanAction: this.requiresHumanAction,
    };
    if (this.details !== undefined) {
      serialized.details = this.details;
    }
    if (this.diagnosticPath !== undefined) {
      serialized.diagnosticPath = this.diagnosticPath;
    }
    if (this.requestId !== undefined) {
      serialized.requestId = this.requestId;
    }
    return serialized;
  }

  static fromSerialized(raw: SerializedBridgeError): BridgeError {
    return new BridgeError(raw.code, raw.message, {
      hint: raw.hint,
      retryable: raw.retryable,
      requiresHumanAction: raw.requiresHumanAction,
      details: raw.details,
      diagnosticPath: raw.diagnosticPath,
      requestId: raw.requestId,
    });
  }
}
