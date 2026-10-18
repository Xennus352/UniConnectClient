import 'server-only';
import { MongoClient, Db, Collection, Document } from 'mongodb';

const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB || 'uniconnect';

if (!uri) {
  throw new Error('MONGODB_URI is not set (see UniConnectClient/.env.local.example)');
}

// Reuse one client across hot reloads / route invocations in the same process.
declare global {
  // eslint-disable-next-line no-var
  var __uniconnectMongo: { client: MongoClient; db: Db } | undefined;
}

function connect(): { client: MongoClient; db: Db } {
  if (!global.__uniconnectMongo) {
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
  teachingAssignments: 'teachingAssignments',
  teachingAssignmentGroups: 'teachingAssignmentGroups',
  generationSessions: 'generationSessions',
  classSchedules: 'classSchedules',
  classSessions: 'classSessions',
  attendance: 'attendance',
  timetableLobbies: 'timetableLobbies',
  examTypes: 'examTypes',
  resultBatches: 'resultBatches',
  examResultDocuments: 'examResultDocuments',
  timetableLocks: 'timetableLocks',
  generationSnapshots: 'generationSnapshots',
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
} as const;

export function newId(): string {
  return crypto.randomUUID();
}

export function nowMs(): number {
  return Date.now();
}
