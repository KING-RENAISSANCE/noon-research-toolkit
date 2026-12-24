// Structured error codes and unified CLI/MCP response envelopes.

export const ERROR_CODES = Object.freeze({
  CHROME_NOT_FOUND: 'CHROME_NOT_FOUND',
  CHROME_NOT_READY: 'CHROME_NOT_READY',
  WAF_OR_CAPTCHA_BLOCKED: 'WAF_OR_CAPTCHA_BLOCKED',
  NETWORK_ERROR: 'NETWORK_ERROR',
  SITE_SWITCH_FAILED: 'SITE_SWITCH_FAILED',
  INVALID_ARGS: 'INVALID_ARGS',
  SNAPSHOT_NOT_FOUND: 'SNAPSHOT_NOT_FOUND',
  UPSTREAM_HTTP_ERROR: 'UPSTREAM_HTTP_ERROR',
});

export class NoonToolError extends Error {
  constructor(code, message, remediation = null, details = null) {
    super(message || code);
    this.name = 'NoonToolError';
    this.code = code || 'UNKNOWN';
    this.remediation = remediation || null;
    this.details = details ?? null;
  }

  toJSON() {
    return {
      code: this.code,
      message: this.message,
      remediation: this.remediation,
      details: this.details,
    };
  }
}

export function makeOkEnvelope(meta, data) {
  return {
    ok: true,
    meta: meta && typeof meta === 'object' ? meta : {},
    data: data === undefined ? null : data,
    error: null,
  };
}

export function makeErrorEnvelope(meta, err) {
  let error;
  if (err instanceof NoonToolError) {
    error = {
      code: err.code,
      message: err.message,
      remediation: err.remediation,
      details: err.details ?? null,
    };
  } else if (err && typeof err === 'object' && err.code && err.message) {
    error = {
      code: String(err.code),
      message: String(err.message),
      remediation: err.remediation ?? null,
      details: err.details ?? null,
    };
  } else {
    error = {
      code: 'UNKNOWN_ERROR',
      message: err instanceof Error ? err.message : String(err),
      remediation: null,
      details: null,
    };
  }
  return {
    ok: false,
    meta: meta && typeof meta === 'object' ? meta : {},
    data: null,
    error,
  };
}
