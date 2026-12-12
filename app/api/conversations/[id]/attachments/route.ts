import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { unauth, badRequest, forbidden, notFound } from '@/lib/route-helpers';
import { allowedExtension, saveFile } from '@/lib/storage';
import type { Conversation, ChatAttachment } from '@/lib/types';

type Ctx = { params: Promise<{ id: string }> };

const MAX_SIZE = 20 * 1024 * 1024;
const MAX_FILES = 8;
const ROOT = 'chat-attachments';

async function requireParticipant(id: string, email: string): Promise<Response | null> {
  const conv = await collection<Conversation>(COL.conversations).findOne({ _id: id });
  if (!conv) return notFound('Conversation not found');
  if (!(conv.participant_ids ?? []).some((e) => e.toLowerCase() === email.toLowerCase())) {
    return forbidden('Not a participant');
  }
  return null;
}

/** Upload chat attachments (multipart, field name `files`). */
export async function POST(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;

  const denied = await requireParticipant(id, identity.email);
  if (denied) return denied;

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return badRequest('Invalid upload');
  }
  const files = formData.getAll('files').filter((f): f is File => f instanceof File);
  if (files.length === 0) return badRequest('No files selected');
  if (files.length > MAX_FILES) return badRequest(`Upload at most ${MAX_FILES} files at once`);

  for (const file of files) {
    if (file.size === 0) return badRequest(`${file.name} is empty`);
    if (file.size > MAX_SIZE) {
      return NextResponse.json({ message: `${file.name} exceeds the ${MAX_SIZE / 1024 / 1024}MB limit` }, { status: 413 });
    }
    if (!allowedExtension(file.name)) {
      return NextResponse.json({ message: `${file.name}: unsupported file type` }, { status: 415 });
    }
  }

  const uploaded: ChatAttachment[] = [];
  for (const file of files) {
    const buffer = Buffer.from(await file.arrayBuffer());
    const stored = await saveFile(`${ROOT}/${id}`, file.name, buffer, file.type || 'application/octet-stream');
    // `path` is relative to the chat-attachments root (kept stable for the
    // message validation + signed-URL replacement in the GET below).
    uploaded.push({
      name: file.name,
      size: file.size,
      mime: file.type || 'application/octet-stream',
      path: stored.key.slice(`${ROOT}/`.length),
    });
  }

  return NextResponse.json({ attachments: uploaded }, { status: 201 });
}

/** Resolve attachment paths to app URLs: `{ urls: { [path]: {url, downloadUrl} } }`. */
export async function GET(request: Request, { params }: Ctx) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  const { id } = await params;

  const denied = await requireParticipant(id, identity.email);
  if (denied) return denied;

  let paths: string[] = [];
  try {
    paths = JSON.parse(new URL(request.url).searchParams.get('paths') ?? '[]') as string[];
  } catch {
    return badRequest('Invalid paths');
  }
  if (paths.length === 0) return NextResponse.json({ urls: {} });
  if (paths.some((p) => typeof p !== 'string' || !p.startsWith(`${id}/`))) {
    return badRequest('Invalid attachment path');
  }

  const urls: Record<string, { url: string; downloadUrl: string }> = {};
  for (const path of paths) {
    const url = `/api/files/${ROOT}/${path}`;
    urls[path] = { url, downloadUrl: `${url}?download=1` };
  }
  return NextResponse.json({ urls });
}
