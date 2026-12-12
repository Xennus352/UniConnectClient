import 'server-only';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { GridFSBucket } from 'mongodb';
import { getDb } from './mongo';

// Media storage.
//
// Local development keeps files under UPLOAD_DIR (default ./uploads). On a
// serverless/container host the filesystem is read-only except /tmp, so setting
// STORAGE_DRIVER=gridfs stores new files in MongoDB GridFS instead. Reads fall
// back to disk, which keeps the seed media that ships with the image working.

export const UPLOAD_ROOT = path.resolve(process.cwd(), process.env.UPLOAD_DIR || 'uploads');

const USE_GRIDFS = process.env.STORAGE_DRIVER === 'gridfs';
const GRIDFS_BUCKET = 'uploads';

let bucket: GridFSBucket | null = null;
function gridBucket(): GridFSBucket {
  if (!bucket) bucket = new GridFSBucket(getDb(), { bucketName: GRIDFS_BUCKET });
  return bucket;
}

const ALLOWED_EXT = new Set([
  'jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'heic', 'heif', 'avif',
  'mp4', 'webm', 'mov', 'm4v',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods',
  'txt', 'csv', 'zip',
]);

export function extOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export function sanitizeName(name: string): string {
  return name.replace(/[^\w.\- ]+/g, '_').replace(/\s+/g, '_').slice(0, 80) || 'file';
}

/** Reject any key that could escape UPLOAD_ROOT (path traversal). */
export function isSafeKey(key: string): boolean {
  if (!key || key.includes('\0')) return false;
  const normalized = key.replace(/\\/g, '/');
  if (normalized.startsWith('/') || normalized.includes('..')) return false;
  return /^[A-Za-z0-9._/-]+$/.test(normalized);
}

function resolveKey(key: string): string {
  const full = path.resolve(UPLOAD_ROOT, key);
  if (full !== UPLOAD_ROOT && !full.startsWith(UPLOAD_ROOT + path.sep)) {
    throw new Error('Invalid storage key');
  }
  return full;
}

export interface StoredFile {
  /** Relative key under UPLOAD_ROOT, e.g. "post-media/<uuid>/photo.png". */
  key: string;
  /** Public app URL that serves the file, e.g. "/api/files/post-media/…". */
  url: string;
  name: string;
  size: number;
  mime: string;
}

async function gridSave(key: string, bytes: Uint8Array, name: string, mime: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const upload = gridBucket().openUploadStream(key, { metadata: { name, mime } });
    upload.on('finish', () => resolve());
    upload.on('error', reject);
    upload.end(Buffer.from(bytes));
  });
}

async function gridRead(key: string): Promise<Buffer | null> {
  const files = await getDb()
    .collection(`${GRIDFS_BUCKET}.files`)
    .find({ filename: key })
    .sort({ uploadDate: -1 })
    .limit(1)
    .toArray();
  if (files.length === 0) return null;
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    gridBucket()
      .openDownloadStream(files[0]._id)
      .on('data', (chunk: Buffer) => chunks.push(chunk))
      .on('end', () => resolve(Buffer.concat(chunks)))
      .on('error', reject);
  });
}

async function gridDelete(key: string): Promise<void> {
  const files = await getDb()
    .collection(`${GRIDFS_BUCKET}.files`)
    .find({ filename: key }, { projection: { _id: 1 } })
    .toArray();
  for (const file of files) {
    await gridBucket().delete(file._id).catch(() => undefined);
  }
}

export async function saveFile(folder: string, name: string, data: Uint8Array | ArrayBuffer, mime?: string): Promise<StoredFile> {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  const safeFolder = folder.replace(/^\/+|\/+$/g, '');
  if (!isSafeKey(safeFolder)) throw new Error('Invalid storage folder');
  const safe = sanitizeName(name);
  const key = `${safeFolder}/${randomUUID()}-${safe}`;
  if (USE_GRIDFS) {
    await gridSave(key, bytes, name, mime || 'application/octet-stream');
  } else {
    const full = resolveKey(key);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, bytes);
  }
  return {
    key,
    url: `/api/files/${key}`,
    name,
    size: bytes.byteLength,
    mime: mime || `application/octet-stream`,
  };
}

export async function deleteFile(key: string): Promise<void> {
  if (!isSafeKey(key)) return;
  if (USE_GRIDFS) {
    await gridDelete(key);
    await fs.rm(resolveKey(key), { force: true }).catch(() => undefined);
    return;
  }
  await fs.rm(resolveKey(key), { force: true });
}

export async function deleteFiles(keys: string[]): Promise<void> {
  await Promise.all(keys.map((k) => deleteFile(k).catch(() => undefined)));
}

export async function readFile(key: string): Promise<Buffer> {
  if (USE_GRIDFS) {
    const stored = await gridRead(key);
    if (stored) return stored;
  }
  return fs.readFile(resolveKey(key));
}

export function allowedExtension(name: string): boolean {
  return ALLOWED_EXT.has(extOf(name));
}
