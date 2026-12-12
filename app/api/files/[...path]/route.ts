import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { unauth, notFound } from '@/lib/route-helpers';
import { isSafeKey, readFile } from '@/lib/storage';
import path from 'node:path';

type Ctx = { params: Promise<{ path: string[] }> };

// Extension → content type for everything the app stores.
const MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  heic: 'image/heic',
  heif: 'image/heif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  json: 'application/json',
  zip: 'application/zip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
};

function contentType(key: string): string {
  const ext = key.slice(key.lastIndexOf('.') + 1).toLowerCase();
  return MIME[ext] ?? 'application/octet-stream';
}

/**
 * Serve a stored file (media, chat attachment, exam result PDF…).
 * Any signed-in user may read; keys are validated against the upload root.
 */
export async function GET(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { path: segments } = await params;

  const key = segments.map((s) => decodeURIComponent(s)).join('/');
  if (!isSafeKey(key)) return notFound('File not found');

  let data: Buffer;
  try {
    data = await readFile(key);
  } catch {
    return notFound('File not found');
  }

  const name = path.basename(key);
  const download = new URL(request.url).searchParams.has('download');
  return new NextResponse(new Uint8Array(data), {
    headers: {
      'Content-Type': contentType(key),
      'Content-Length': String(data.byteLength),
      'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${encodeURIComponent(name)}"`,
      'Cache-Control': 'private, max-age=3600',
    },
  });
}
