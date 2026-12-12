import 'server-only';
import { NextResponse } from 'next/server';
import { getSessionIdentity } from '@/lib/auth';
import { collection, COL } from '@/lib/mongo';
import { withId, unauth, forbidden, badRequest } from '@/lib/route-helpers';
import { saveFile } from '@/lib/storage';
import { emitToAll, emitToUsers } from '@/lib/realtime/emit';
import { RT } from '@/lib/realtime/events';
import { notify } from '@/lib/social';
import type { ExamResultRow, ExamResultBatchRow } from '@/lib/types';

const MAX_FILE_SIZE = 15 * 1024 * 1024;
const MAX_FILES = 200;
const ROLL_RE = /^UCSTGO-\d+$/i;
const FOLDER_RE = /^[a-zA-Z0-9][a-zA-Z0-9 \-]*$/;

interface DistributeFile {
  fileName: string;
  rollNo: string;
  base64: string;
  semester?: string;
  studentId?: string;
  studentUserId: string;
  studentEmail: string;
  studentName: string;
}

interface FileResult {
  fileName: string;
  rollNo: string;
  ok: boolean;
  error?: string;
}

function sanitizeFolder(v: string): string {
  return v.trim().replace(/\/+/g, '-').slice(0, 60);
}

/**
 * Publish a batch of exam-result PDFs. Files are stored on disk through the
 * shared local storage helper (`/api/files/...`), one record is written per
 * student and every recipient gets an instant `exam-result` notification.
 */
export async function POST(request: Request) {
  const identity = await getSessionIdentity();
  if (!identity) return unauth();
  if (identity.role !== 'admin' && identity.role !== 'student-affair') return forbidden('Not authorized');

  const body = await request.json().catch(() => null);
  const year = typeof body?.year === 'string' ? sanitizeFolder(body.year) : '';
  const semester = typeof body?.semester === 'string' ? sanitizeFolder(body.semester) : '';
  const examType = typeof body?.examType === 'string' ? sanitizeFolder(body.examType) : 'Exam';
  const files: DistributeFile[] = Array.isArray(body?.files) ? body.files : [];

  if (!year) return badRequest('Academic year is required');
  if (!FOLDER_RE.test(year) || (semester && !FOLDER_RE.test(semester))) {
    return badRequest('Invalid year or semester value');
  }
  if (files.length === 0) return badRequest('No files provided');
  if (files.length > MAX_FILES) return badRequest(`At most ${MAX_FILES} files per batch`);

  const invalid = files.some(
    (f) =>
      !f ||
      typeof f.fileName !== 'string' ||
      !ROLL_RE.test(f.rollNo ?? '') ||
      typeof f.base64 !== 'string' ||
      f.base64.length === 0 ||
      typeof f.studentEmail !== 'string' ||
      typeof f.studentName !== 'string'
  );
  if (invalid) return badRequest('Invalid file metadata');

  const fileSemesters = files.map((f) => sanitizeFolder(f.semester ?? '')).filter(Boolean);
  const distinctSemesters = [...new Set(fileSemesters)];
  const batchSemester =
    distinctSemesters.length === 1
      ? distinctSemesters[0]
      : distinctSemesters.length > 1
        ? 'Multi-Semester'
        : semester || 'Unassigned';

  const now = Date.now();
  const batch = withId<Omit<ExamResultBatchRow, '_id' | 'id'>>({
    exam_type: examType || 'Exam',
    semester: batchSemester,
    academic_year: year,
    total_files: files.length,
    status: 'PUBLISHED',
    created_by: identity.email ?? null,
    created_at: now,
  }) as ExamResultBatchRow;

  const results: FileResult[] = [];
  const successSemesters = new Set<string>();
  const emailSemesters = new Map<string, Set<string>>();
  const created: ExamResultRow[] = [];
  let succeeded = 0;

  for (const file of files) {
    try {
      const fileSemester = sanitizeFolder(file.semester ?? '') || semester || 'Unassigned';
      if (!FOLDER_RE.test(fileSemester)) throw new Error('Invalid semester value');

      const bytes = Buffer.from(file.base64, 'base64');
      if (bytes.length === 0) throw new Error('Empty file');
      if (bytes.length > MAX_FILE_SIZE) throw new Error(`Exceeds ${MAX_FILE_SIZE / 1024 / 1024}MB limit`);

      const stored = await saveFile(
        `exam-results/${year}/${fileSemester}`,
        `${file.rollNo.toUpperCase()}_exam_result.pdf`,
        bytes,
        'application/pdf'
      );

      const row = withId<Omit<ExamResultRow, '_id' | 'id'>>({
        user_id: file.studentUserId || null,
        student_id: file.studentId || null,
        recipient_email: file.studentEmail.toLowerCase(),
        roll_number: file.rollNo.toUpperCase(),
        year,
        semester: fileSemester,
        file_name: file.fileName,
        file_url: stored.url,
        storage_path: stored.key,
        student_name: file.studentName || null,
        batch_id: batch.id,
        created_at: Date.now(),
      }) as ExamResultRow;
      created.push(row);

      succeeded += 1;
      successSemesters.add(fileSemester);
      const set = emailSemesters.get(file.studentEmail.toLowerCase()) ?? new Set<string>();
      set.add(fileSemester);
      emailSemesters.set(file.studentEmail.toLowerCase(), set);
      results.push({ fileName: file.fileName, rollNo: file.rollNo, ok: true });
    } catch (err) {
      results.push({
        fileName: file.fileName,
        rollNo: file.rollNo,
        ok: false,
        error: err instanceof Error ? err.message : 'Distribution failed',
      });
    }
  }

  if (succeeded === 0) {
    return NextResponse.json(
      { sent: 0, succeeded: 0, failed: files.length, total: files.length, results, message: 'No files uploaded — batch not created' },
      { status: 400 }
    );
  }

  batch.total_files = succeeded;
  await collection<ExamResultBatchRow>(COL.examResultBatches).insertOne(batch);
  await collection<ExamResultRow>(COL.examResults).insertMany(created);

  const notificationRows = [...emailSemesters.entries()].map(([email, sems]) => {
    const label = sems.size === 1 ? [...sems][0] : 'Multiple Semesters';
    return {
      recipient_email: email,
      recipient_role: null,
      type: 'exam-result',
      message: `Your ${batch.exam_type} results (${label}, ${year}) have been published!`,
      post_id: null,
      conversation_id: null,
      actor_email: identity.email,
      actor_name: identity.name,
      created_at: Date.now(),
      read: false,
    };
  });
  await notify(notificationRows);

  emitToUsers([...emailSemesters.keys()], RT.examResultNew, { batch_id: batch.id });
  emitToAll(RT.examResultBatch, {
    batch_id: batch.id,
    action: 'created',
    status: batch.status,
    total_files: batch.total_files,
  });

  return NextResponse.json({
    batchId: batch.id,
    sent: succeeded,
    succeeded,
    failed: files.length - succeeded,
    total: files.length,
    semesters: successSemesters.size,
    results,
  });
}
