// ============================================================================
// LOSSLESS PRE-IMAGE STORE -- durable, verified, and the ONLY thing that can
// make an update recoverable.
//
// WHY THIS EXISTS. An update is only reversible if the document as it was
// BEFORE the write is preserved exactly. Redacted output is for logs and is
// never a valid pre-image: a redacted password hash cannot restore a password
// hash, and a redacted e-mail cannot restore an e-mail. The previous framework
// had no lossless store, so `manifest.savePreImage()` always threw and the
// update path refused every update. That was the correct fail-closed
// behaviour, but it made updates permanently impossible rather than merely
// gated.
//
// WHAT "LOSSLESS" MEANS HERE. The document is serialised as BSON, the binary
// form the MongoDB driver itself uses. BSON round-trips ObjectId, Date, Long,
// Decimal128, Binary, Timestamp, BSONRegExp and nested arrays/documents
// without loss. A JSON encoding would NOT: it would flatten every Date to a
// string and every ObjectId to a hex string, so the restored document would
// differ from the original. The store therefore uses BSON, not JSON.
//
// DURABILITY. Every pre-image is written with `fsync` on the file and on the
// containing directory, so a crash cannot leave a half-written pre-image that
// later looks valid. The write is then READ BACK and re-hashed: a pre-image is
// only reported as captured once it has been proven to survive the write.
//
// VERIFICATION BEFORE EVERY UPDATE. `verify()` re-reads the stored bytes,
// re-computes the checksum and compares it with the expected hash. The update
// executor calls it immediately before each permitted update, so a pre-image
// that was deleted, truncated or tampered with between planning and writing
// ABORTS the batch instead of producing an unrecoverable write.
//
// This module performs no database access. It only touches the local
// filesystem, and only under the configured runs directory.
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { BSON } from 'mongodb';
import { assertSafeSegment } from './manifest.mjs';

export const PRE_IMAGE_FORMAT = 'bson';
export const PRE_IMAGE_SUFFIX = '.bson';
export const PRE_IMAGE_CHECKSUM_SUFFIX = '.sha256';

export class PreImageError extends Error {
  constructor(message, code = 'PRE_IMAGE_ERROR') {
    super(message);
    this.name = 'PreImageError';
    this.code = code;
  }
}

export class PreImageVerificationError extends Error {
  constructor(message, reason) {
    super(message);
    this.name = 'PreImageVerificationError';
    this.code = 'PRE_IMAGE_VERIFICATION_FAILED';
    this.reason = reason;
  }
}

/** SHA-256 of the BSON bytes. Integrity of the stored artefact, not of the doc. */
export function bytesHash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * A collection/id pair must map to a filesystem-safe path. The id is hashed so
 * that ANY id (including one containing a separator) is safe, and the readable
 * part is kept only as a prefix for human inspection.
 */
export function preImageFileName(collection, id) {
  const digest = createHash('sha256').update(String(id)).digest('hex').slice(0, 32);
  const readable = String(id).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 48);
  return `${readable}-${digest}${PRE_IMAGE_SUFFIX}`;
}

export class PreImageStore {
  /**
   * @param {{dir:string, runId?:string, phase?:string, scope?:object}} init
   */
  constructor({ dir, runId = null, phase = null, scope = null } = {}) {
    if (!dir) throw new PreImageError('pre-image directory is required');
    this.dir = path.resolve(String(dir));
    this.runId = runId ? assertSafeSegment(runId, 'runId') : null;
    this.phase = phase ? assertSafeSegment(phase, 'phase') : null;
    this.scope = scope || null;
    this._assertContained(this.dir);
  }

  _assertContained(target) {
    const resolved = path.resolve(target);
    if (resolved !== this.dir && !resolved.startsWith(this.dir + path.sep)) {
      throw new PreImageError('refusing to use a path outside the configured pre-image directory');
    }
  }

  _collectionDir(collection) {
    let safe;
    try {
      safe = assertSafeSegment(collection, 'collection');
    } catch (err) {
      throw new PreImageError(`collection is unsafe: ${err.message}`);
    }
    const dir = path.join(this.dir, safe);
    this._assertContained(dir);
    return dir;
  }

  _pathsFor(collection, id) {
    const dir = this._collectionDir(collection);
    const file = path.join(dir, preImageFileName(collection, id));
    this._assertContained(file);
    return { file, checksum: `${file}${PRE_IMAGE_CHECKSUM_SUFFIX}` };
  }

  /**
   * Capture a LOSSLESS pre-image of a document.
   *
   * The write is durable (fsync) and is then READ BACK and re-hashed. The
   * capture is only reported as successful once the stored artefact has been
   * proven to match what was written.
   *
   * @param {{collection:string, id:string, doc:object}} args
   * @returns {{lossless:true, collection:string, id:string, doc:object, hash:string, bytes:number, capturedAt:string, file:string}}
   */
  capture({ collection, id, doc } = {}) {
    if (!collection) throw new PreImageError('collection is required');
    if (id === null || id === undefined) throw new PreImageError('id is required');
    if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) {
      throw new PreImageError('a pre-image must be a plain document');
    }

    const bytes = BSON.serialize(doc);
    const hash = bytesHash(bytes);
    const { file, checksum } = this._pathsFor(collection, id);

    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Durable write: the file's contents reach the device before we return.
    const fd = fs.openSync(file, 'w');
    try {
      fs.writeSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // The directory entry must also be durable, or the file itself could vanish
    // after a crash even though its contents were flushed.
    try {
      const dirFd = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    } catch {
      // Directory fsync is not supported everywhere; the file fsync above is the
      // load-bearing part. A failure here must not fail the capture.
    }
    fs.writeFileSync(checksum, `${hash}  ${path.basename(file)}\n`, 'utf8');

    // READ BACK and verify. A capture that cannot be read back is not a
    // capture.
    const verified = this.verify({ collection, id, expectedHash: hash });
    if (!verified.ok) {
      throw new PreImageVerificationError(
        `pre-image for ${collection}/${id} was written but could not be verified: ${verified.reason}`,
        verified.reason,
      );
    }

    return {
      lossless: true,
      collection: String(collection),
      id: String(id),
      doc,
      hash,
      bytes: bytes.length,
      capturedAt: new Date().toISOString(),
      file,
    };
  }

  /**
   * Read a captured pre-image back and verify its integrity.
   *
   * @param {{collection:string, id:string, expectedHash?:string}} args
   * @returns {{ok:boolean, reason:string|null, preImage:object|null}}
   */
  verify({ collection, id, expectedHash = null } = {}) {
    let file;
    let checksum;
    try {
      ({ file, checksum } = this._pathsFor(collection, id));
    } catch (err) {
      return { ok: false, reason: `pre-image path is invalid: ${err.message}`, preImage: null };
    }
    if (!fs.existsSync(file)) {
      return { ok: false, reason: 'no pre-image is stored for this identity', preImage: null };
    }
    if (!fs.existsSync(checksum)) {
      return { ok: false, reason: 'the pre-image has no checksum sidecar', preImage: null };
    }

    let bytes;
    try {
      bytes = fs.readFileSync(file);
    } catch (err) {
      return { ok: false, reason: `the pre-image could not be read: ${err.message}`, preImage: null };
    }
    const stored = fs.readFileSync(checksum, 'utf8').trim().split(/\s+/)[0];
    const actual = bytesHash(bytes);
    if (stored !== actual) {
      return { ok: false, reason: 'the pre-image does not match its checksum (it was modified or truncated)', preImage: null };
    }
    if (expectedHash && expectedHash !== actual) {
      return { ok: false, reason: 'the pre-image hash does not match the hash recorded at capture time', preImage: null };
    }

    let doc;
    try {
      doc = BSON.deserialize(bytes);
    } catch (err) {
      return { ok: false, reason: `the pre-image is not readable BSON: ${err.message}`, preImage: null };
    }

    return {
      ok: true,
      reason: null,
      preImage: {
        lossless: true,
        collection: String(collection),
        id: String(id),
        doc,
        hash: actual,
        bytes: bytes.length,
        capturedAt: fs.statSync(file).mtime.toISOString(),
        file,
      },
    };
  }

  /**
   * Read a captured pre-image. Throws when it is missing or corrupt, so a
   * caller can never mistake "no pre-image" for "a pre-image".
   */
  read({ collection, id } = {}) {
    const res = this.verify({ collection, id });
    if (!res.ok) {
      throw new PreImageVerificationError(
        `pre-image for ${collection}/${id} is unusable: ${res.reason}`,
        res.reason,
      );
    }
    return res.preImage;
  }

  /** Every stored pre-image, for a recovery sweep. */
  list() {
    const out = [];
    if (!fs.existsSync(this.dir)) return out;
    for (const collection of fs.readdirSync(this.dir, { withFileTypes: true })) {
      if (!collection.isDirectory()) continue;
      const dir = path.join(this.dir, collection.name);
      for (const file of fs.readdirSync(dir)) {
        if (!file.endsWith(PRE_IMAGE_SUFFIX)) continue;
        out.push({ collection: collection.name, file: path.join(dir, file) });
      }
    }
    return out;
  }

  /**
   * Restore a document from its pre-image, WITHOUT writing it anywhere. The
   * caller decides whether and where to put it back; this only proves the
   * recovery data is intact and yields the original document.
   */
  restore({ collection, id } = {}) {
    const pre = this.read({ collection, id });
    return { restored: true, doc: pre.doc, hash: pre.hash, verified: true };
  }
}

/**
 * Build a store. The directory must already be inside the runs directory the
 * caller controls; the store itself refuses to escape it.
 */
export function createPreImageStore({ dir, runId = null, phase = null, scope = null } = {}) {
  return new PreImageStore({ dir, runId, phase, scope });
}
