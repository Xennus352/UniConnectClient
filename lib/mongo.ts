import 'server-only';
import { MongoClient, Db, Collection } from 'mongodb';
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

function connect(): { client: MongoClient; db: Db } {
  if (!global.__uniconnectMongo) {
    // Fail-closed: refuse to connect if database configuration is unsafe.
    const guard = validateDbConfig();
    if (guard.ok === false) {
      throw new Error(guard.message);
    }
    const client = new MongoClient(uri as string, { maxPoolSize: 10 });
    global.__uniconnectMongo = { client, db: client.db(dbName) };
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
