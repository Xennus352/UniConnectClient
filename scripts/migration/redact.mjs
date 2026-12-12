// ============================================================================
// Redaction for LOGS AND DIAGNOSTICS ONLY.
//
// This module must NEVER be used to produce rollback pre-images. A redacted
// document cannot restore original values (see manifest.mjs, which refuses to
// persist redacted pre-images).
//
// Fixes over the previous version:
//   * no more `name$` over-matching (unitName/courseName/roleName are kept),
//   * string VALUES are scrubbed for emails / URIs / tokens / `password=...`,
//   * object KEYS that look like emails/URIs/tokens are replaced,
//   * Error objects are reduced to name + redacted message (no stack),
//   * fingerprints are labelled as correlation pseudonyms, not anonymisation.
// ============================================================================

import { createHash } from 'node:crypto';

/** Correlation fingerprint. NOT anonymisation: low-entropy inputs are guessable. */
export function sha256Prefix(value, bytes = 8) {
  return createHash('sha256').update(String(value ?? '')).digest('hex').slice(0, bytes * 2);
}

const SECRET_KEYS = new Set([
  'password', 'passwd', 'pwd', 'passwordhash', 'password_hash', 'hash', 'salt',
  'token', 'tokenhash', 'secret', 'sessionsecret', 'session_secret', 'apikey',
  'api_key', 'authorization', 'auth', 'credential', 'credentials', 'cookie',
  'privatekey', 'private_key', 'refreshtoken', 'refresh_token', 'accesstoken', 'access_token',
]);

const PII_KEYS = new Set([
  'email', 'e_mail', 'mail', 'phone', 'mobile', 'telephone', 'address',
  'rollno', 'roll_no', 'staffno', 'staff_no', 'studentno', 'student_no',
  'nid', 'nationalid', 'national_id', 'dob', 'birthdate', 'birth_date',
  'firstname', 'first_name', 'lastname', 'last_name', 'fullname', 'full_name',
  'displayname', 'display_name', 'name', 'username', 'user_name', 'guardianname',
]);

// Non-global variants for `RegExp.test` (no lastIndex statefulness).
const EMAIL_TEST = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const URI_TEST = /(?:mongodb|postgres|postgresql|mysql|mariadb|redis|amqp|https?)(?:\+srv)?:\/\//i;
const TOKEN_TEST = /^(eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}|[A-Fa-f0-9]{32,})$/;

// Global variants for replacement.
const URI_RE = /(?:mongodb|postgres|postgresql|mysql|mariadb|redis|amqp|https?)(?:\+srv)?:\/\/[^\s"'<>\\]+/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g;
const KEYVAL_SECRET_RE = /\b(bearer|token|apikey|api[_-]?key|password|passwd|pwd|secret)\s*[:=]\s*[^\s,;"']+/gi;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export function scrubString(value) {
  return String(value)
    .replace(URI_RE, '<redacted-uri>')
    .replace(JWT_RE, '<redacted-token>')
    .replace(KEYVAL_SECRET_RE, '<redacted-secret>')
    .replace(EMAIL_RE, '<redacted-email>');
}

function normalisedKey(key) {
  return String(key).toLowerCase().replace(/[\s-]/g, '');
}

function keyKind(key) {
  const k = normalisedKey(key);
  if (SECRET_KEYS.has(k)) return 'secret';
  if (PII_KEYS.has(k)) return 'pii';
  if (EMAIL_TEST.test(String(key)) || URI_TEST.test(String(key)) || TOKEN_TEST.test(String(key))) return 'pii';
  return 'plain';
}

function marker(kind, raw, opts) {
  if (!opts.fingerprints) return kind === 'secret' ? '<redacted-secret>' : '<redacted-pii>';
  // Labelled as a correlation pseudonym, not anonymisation.
  return `corr:${kind}:${sha256Prefix(raw, 6)}`;
}

/**
 * @param {unknown} value
 * @param {{ maxDepth?: number, fingerprints?: boolean }} [opts]
 */
export function redact(value, opts = {}) {
  const maxDepth = opts.maxDepth ?? 6;
  const options = { fingerprints: opts.fingerprints !== false };
  return walk(value, 0, maxDepth, options);
}

function walk(value, depth, maxDepth, options) {
  if (depth > maxDepth) return '<max-depth>';
  if (value === null) return null;

  const t = typeof value;
  if (t === 'undefined') return undefined;
  if (t === 'number' || t === 'boolean') return value;
  if (t === 'bigint') return `${value}n`;
  if (t === 'string') return scrubString(value);
  if (t === 'symbol') return '<symbol>';
  if (t === 'function') return '<function>';

  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return { name: value.name, message: scrubString(value.message || '') };
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
    const len = value.byteLength ?? 0;
    return `<binary:${len} bytes>`;
  }
  if (Array.isArray(value)) return value.map((v) => walk(v, depth + 1, maxDepth, options));

  if (t === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      const kind = keyKind(key);
      let safeKey = key;
      if (kind !== 'plain' && (EMAIL_TEST.test(key) || URI_TEST.test(key) || TOKEN_TEST.test(key))) {
        safeKey = marker('pii', key, options);
      } else if (kind === 'plain') {
        safeKey = scrubString(key);
      }
      if (kind === 'secret' || kind === 'pii') {
        out[safeKey] = val == null ? val : marker(kind, typeof val === 'string' ? val : JSON.stringify(val), options);
      } else {
        out[safeKey] = walk(val, depth + 1, maxDepth, options);
      }
    }
    return out;
  }
  return '<unknown>';
}

/** Safe human label for a connection string: scheme only, never host or credentials. */
export function uriLabel(uri) {
  if (!uri) return '(unset)';
  const m = /^([A-Za-z][A-Za-z0-9+.\-]*):\/\//.exec(String(uri));
  return m ? `${m[1].toLowerCase()}://<redacted>` : '(unparseable)';
}

function safeString(value) {
  try {
    return scrubString(String(value));
  } catch {
    return '<unprintable>';
  }
}

/**
 * Flatten a thrown value into a short, redacted one-line string.
 * Never includes a stack, a driver object, or the raw error payload.
 */
export function sanitizeError(err) {
  if (err == null) return '<no error>';
  if (typeof err === 'string') return scrubString(err);
  if (err instanceof Error) {
    const code = err && err.code ? ` [${safeString(err.code)}]` : '';
    const name = safeString(err.name || 'Error');
    return `${name}${code}: ${scrubString(err.message || '')}`.trim();
  }
  return safeString(err);
}

/** Structured, redacted error descriptor for diagnostics. */
export function sanitizeErrorObject(err) {
  if (err instanceof Error) {
    return {
      name: safeString(err.name || 'Error'),
      message: scrubString(err.message || ''),
      code: err.code ? safeString(err.code) : undefined,
    };
  }
  return { name: 'NonError', message: sanitizeError(err) };
}
