import 'server-only';
import { MongoClient, Db, Collection, IndexDescription } from 'mongodb';
import type { Document } from 'mongodb';
import { validateDbConfig as validateDbConfigShared } from './db-config.mjs';

const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB || 'uniconnect';

if (!uri) {
  throw new Error('MONGODB_URI is not set (see UniConnectClient/.env.local.example)');
}

/**
 * Fail-closed database configuration validation.
 *
 * The implementation is shared with the plain-ESM custom server in
 * lib/db-config.mjs so `node server.mjs` never has to import TypeScript.
 */
export const validateDbConfig = validateDbConfigShared;

// Reuse one client across hot reloads / route invocations in the same process.
declare global {
  var __uniconnectMongo: { client: MongoClient; db: Db } | undefined;
}

async function fixSocialIndexes(db: Db): Promise<void> {
  try {
    // Fix postLikes indexes
    const postLikes = db.collection('postLikes');
    const postLikesIndexes = await postLikes.indexes();
    
    // Drop problematic camelCase indexes
    const badPostIndexes = postLikesIndexes.filter(idx => 
      Object.keys(idx.key).some(k => k === 'postId' || k === 'userEmail')
    );
    for (const idx of badPostIndexes) {
      console.log(`[mongo] Dropping bad index ${idx.name} on postLikes`);
      if (idx.name) await postLikes.dropIndex(idx.name);
    }

    // Create correct snake_case indexes
    const postLikesRequired: IndexDescription[] = [
      { key: { post_id: 1, user_email: 1 }, name: 'post_id_1_user_email_1_unique', unique: true },
      { key: { post_id: 1, created_at: -1 }, name: 'post_id_1_created_at_-1' },
    ];
    for (const idxDef of postLikesRequired) {
      const exists = postLikesIndexes.some(i => i.name === idxDef.name);
      if (!exists) {
        console.log(`[mongo] Creating index ${idxDef.name} on postLikes`);
        await postLikes.createIndex(idxDef.key, { name: idxDef.name, ...(idxDef.unique ? { unique: true } : {}) });
      }
    }

    // Fix activityLikes indexes
    const activityLikes = db.collection('activityLikes');
    const activityLikesIndexes = await activityLikes.indexes();
    
    // Drop problematic camelCase indexes
    const badActivityIndexes = activityLikesIndexes.filter(idx => 
      Object.keys(idx.key).some(k => k === 'activityId' || k === 'userEmail')
    );
    for (const idx of badActivityIndexes) {
      console.log(`[mongo] Dropping bad index ${idx.name} on activityLikes`);
      if (idx.name) await activityLikes.dropIndex(idx.name);
    }

    // Create correct snake_case indexes
    const activityLikesRequired: IndexDescription[] = [
      { key: { activity_id: 1, user_email: 1 }, name: 'activity_id_1_user_email_1_unique', unique: true },
      { key: { activity_id: 1, created_at: -1 }, name: 'activity_id_1_created_at_-1' },
    ];
    for (const idxDef of activityLikesRequired) {
      const exists = activityLikesIndexes.some(i => i.name === idxDef.name);
      if (!exists) {
        console.log(`[mongo] Creating index ${idxDef.name} on activityLikes`);
        await activityLikes.createIndex(idxDef.key, { name: idxDef.name, ...(idxDef.unique ? { unique: true } : {}) });
      }
    }
  } catch (err) {
    // Don't crash on index fix failures, just log
    console.error('[mongo] Index fix failed (non-fatal):', err);
  }
}

function connect(): { client: MongoClient; db: Db } {
  if (!global.__uniconnectMongo) {
    // Fail-closed: refuse to connect if database configuration is unsafe.
    const guard = validateDbConfig();
    if (guard.ok === false) {
      throw new Error(guard.message);
    }
    const client = new MongoClient(uri as string, { maxPoolSize: 10 });
    global.__uniconnectMongo = { client, db: client.db(dbName) };
    
    // Fix social indexes on startup (fire-and-forget, non-blocking)
    fixSocialIndexes(global.__uniconnectMongo.db).catch(err => 
      console.error('[mongo] Background index fix failed:', err)
    );
  }
  return global.__uniconnectMongo;
}

export function getDb(): Db {
  return connect().db;
}

export function getClient(): MongoClient {
  return connect().client;
}

export function collection<T extends Document = Document>(name: string): Collection<T> {
  return getDb().collection<T>(name);
}

/** All collection names the app uses (centralised to avoid typos). */
export const COL = {
  roles: 'roles',
  users: 'users',
  organizationalUnits: 'organizationalUnits',
  positions: 'positions',
  staff: 'staff',
  staffPositionAssignments: 'staffPositionAssignments',
  majors: 'majors',
  semesters: 'semesters',
  sections: 'sections',
  academicTerms: 'academicTerms',
  students: 'students',
  courses: 'courses',
  courseMeetingRequirements: 'courseMeetingRequirements',
  timeSlots: 'timeSlots',
  rooms: 'rooms',
  sectionRooms: 'sectionRooms',
  teachingAssignments: 'teachingAssignments',
  teachingAssignmentGroups: 'teachingAssignmentGroups',
  generationSessions: 'generationSessions',
  generationJobs: 'generationJobs',
  classSchedules: 'classSchedules',
  classSessions: 'classSessions',
  attendance: 'attendance',
  timetableLobbies: 'timetableLobbies',
  timetableLobbyMembers: 'timetableLobbyMembers',
  examTypes: 'examTypes',
  resultBatches: 'resultBatches',
  examResultDocuments: 'examResultDocuments',
  timetableLocks: 'timetableLocks',
  generationSnapshots: 'generationSnapshots',
  generationEvents: 'generationEvents',
  // social / communication
  posts: 'posts',
  postLikes: 'postLikes',
  postComments: 'postComments',
  postShares: 'postShares',
  conversations: 'conversations',
  chatMessages: 'chatMessages',
  messageReads: 'messageReads',
  notifications: 'notifications',
  userPresence: 'userPresence',
  events: 'events',
  eventRegistrations: 'eventRegistrations',
  activities: 'activities',
  activityLikes: 'activityLikes',
  activityComments: 'activityComments',
  activityShares: 'activityShares',
  examResults: 'examResults',
  examResultBatches: 'examResultBatches',
  // finance / preferences
  financeRecords: 'financeRecords',
  userSettings: 'userSettings',
} as const;

export function newId(): string {
  return crypto.randomUUID();
}

export function nowMs(): number {
  return Date.now();
}
