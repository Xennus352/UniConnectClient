import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { unauth, badRequest, forbidden } from '@/lib/route-helpers';
import { allowedExtension, deleteFile, isSafeKey, saveFile } from '@/lib/storage';

const MAX_SIZE = 100 * 1024 * 1024;

// Which sub-folders clients may write to (chat attachments upload through
// their own conversation-scoped route instead).
const ALLOWED_FOLDERS = new Set(['post-media', 'activity-media', 'event-images']);

/** Upload one media file: multipart `file` + `folder` → `{ url, key, ... }`. */
export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return badRequest('Invalid upload');
  }

  const folder = String(formData.get('folder') ?? '');
  if (!ALLOWED_FOLDERS.has(folder)) return badRequest('Invalid upload folder');

  const file = formData.get('file');
  if (!(file instanceof File)) return badRequest('No file selected');
  if (file.size === 0) return badRequest('File is empty');
  if (file.size > MAX_SIZE) {
    return NextResponse.json({ message: `File exceeds the ${MAX_SIZE / 1024 / 1024}MB limit` }, { status: 413 });
  }
  if (!allowedExtension(file.name)) {
    return NextResponse.json({ message: 'Unsupported file type' }, { status: 415 });
  }

  const bytes = Buffer.from(await file.arrayBuffer());
  const stored = await saveFile(folder, file.name, bytes, file.type || 'application/octet-stream');
  return NextResponse.json(
    { url: stored.url, key: stored.key, name: file.name, size: file.size, mime: stored.mime },
    { status: 201 }
  );
}

/** Best-effort cleanup for a failed upload: `?key=post-media/...`. */
export async function DELETE(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();

  const key = new URL(request.url).searchParams.get('key') ?? '';
  const folder = key.split('/')[0];
  if (!ALLOWED_FOLDERS.has(folder)) return forbidden('Invalid key');
  if (!isSafeKey(key)) return badRequest('Invalid key');

  await deleteFile(key);
  return NextResponse.json({ ok: true });
}
