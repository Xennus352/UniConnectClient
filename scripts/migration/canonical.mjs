// ============================================================================
// Canonical serialisation + full-document hashing.
//
// The hash MUST be sensitive to:
//   * nested keys (no top-level-only replacer),
//   * BSON type identity (ObjectId vs string, Int32 vs Double vs Long, ...),
//   * array order and element count.
//
// This module is pure: no database imports, no I/O.
// ============================================================================

import { createHash } from 'node:crypto';

const MAX_DEPTH = 64;

function numTag(n) {
  if (Number.isNaN(n)) return 'nan';
  if (n === Infinity) return 'inf';
  if (n === -Infinity) return '-inf';
  if (Object.is(n, -0)) return '-0';
  return String(n);
}

function bsonTag(bs, v, depth, stack) {
  switch (bs) {
    case 'ObjectId':
      return 'bson:oid:' + (typeof v.toHexString === 'function' ? v.toHexString() : String(v));
    case 'Decimal128':
      return 'bson:dec:' + String(v.toString());
    case 'Long': {
      const big = typeof v.toBigInt === 'function' ? v.toBigInt().toString() : String(v);
      return 'bson:long:' + (v.unsigned ? 'u' : 's') + ':' + big;
    }
    case 'Int32':
      return 'bson:i32:' + String(v.value);
    case 'Double':
      return 'bson:f64:' + numTag(Number(v.value));
    case 'Binary': {
      const raw = v.buffer ?? (typeof v.value === 'function' ? v.value() : v.value);
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw || []);
      return 'bson:bin:' + String(v.sub_type ?? v.subType ?? 0) + ':' + buf.toString('base64');
    }
    case 'Timestamp':
      return 'bson:ts:' + String(v.t ?? v.low ?? 0) + ':' + String(v.i ?? v.high ?? 0);
    case 'BSONRegExp':
      return 'bson:regex:' + String(v.pattern) + '/' + String(v.options);
    case 'BSONSymbol':
      return 'bson:sym:' + String(v.value);
    case 'Code':
      return 'bson:code:' + String(v.code);
    case 'MinKey':
      return 'bson:minkey';
    case 'MaxKey':
      return 'bson:maxkey';
    default:
      return 'bson:' + bs + ':' + walkShallow(v, depth, stack);
  }
}

/** Fallback for unknown tagged objects: serialise own enumerable keys, sorted. */
function walkShallow(v, depth, stack) {
  const keys = Object.keys(v).sort();
  const parts = keys.map((k) => 'k' + k.length + ':' + k + '=' + walk(v[k], depth + 1, stack));
  return '{' + parts.join(',') + '}';
}

function walk(v, depth, stack) {
  if (depth > MAX_DEPTH) return '#max-depth';
  if (v === null) return 'null';

  switch (typeof v) {
    case 'undefined':
      return 'undef';
    case 'boolean':
      return v ? 'bool:true' : 'bool:false';
    case 'number':
      return 'num:' + numTag(v);
    case 'bigint':
      return 'bigint:' + v.toString();
    case 'string':
      return 'str' + v.length + ':' + v;
    case 'symbol':
      return 'sym:' + String(v.description ?? '');
    case 'function':
      return 'fn:' + (v.name || 'anonymous');
    default:
      break;
  }

  if (v instanceof Date) return 'date:' + (Number.isNaN(v.getTime()) ? 'invalid' : v.toISOString());
  if (v instanceof RegExp) return 'regex:' + v.source + '/' + v.flags;
  if (v instanceof Error) return 'error:' + v.name + ':' + String(v.message ?? '');

  if (v instanceof ArrayBuffer) return 'abuf:' + Buffer.from(new Uint8Array(v)).toString('base64');
  if (ArrayBuffer.isView(v)) {
    const name = (v.constructor && v.constructor.name) || 'view';
    const bytes = v instanceof DataView
      ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength)
      : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
    return 'view:' + name + ':' + Buffer.from(bytes).toString('base64');
  }

  if (typeof v._bsontype === 'string') return bsonTag(v._bsontype, v, depth, stack);

  if (stack.has(v)) return 'cycle';
  stack.add(v);
  try {
    if (Array.isArray(v)) {
      return 'arr[' + v.length + ']{' + v.map((x) => walk(x, depth + 1, stack)).join(',') + '}';
    }
    if (v instanceof Set) {
      const parts = [...v].map((x) => walk(x, depth + 1, stack)).sort();
      return 'set[' + parts.length + ']{' + parts.join(',') + '}';
    }
    if (v instanceof Map) {
      const parts = [...v.entries()]
        .map(([k, val]) => walk(k, depth + 1, stack) + '=>' + walk(val, depth + 1, stack))
        .sort();
      return 'map[' + parts.length + ']{' + parts.join(',') + '}';
    }
    if (typeof v === 'object') {
      const keys = Object.keys(v).sort();
      return 'obj{' + keys.map((k) => 'k' + k.length + ':' + k + '=' + walk(v[k], depth + 1, stack)).join(',') + '}';
    }
  } finally {
    stack.delete(v);
  }
  return 'unknown:' + typeof v;
}

/** Deterministic, type-aware canonical string for a value. */
export function canonicalize(value) {
  return walk(value, 0, new Set());
}

/** Full SHA-256 (hex) of the canonical form. Stable across key insertion order. */
export function canonicalHash(value) {
  return createHash('sha256').update(canonicalize(value)).digest('hex');
}

/** Alias used by the manifest. */
export function docHash(doc) {
  return canonicalHash(doc);
}
