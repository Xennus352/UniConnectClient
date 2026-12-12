// ============================================================================
// UniConnect — social / communication / finance demo seed.
//
// The collections already exist and every API route is real; they were simply
// empty. This script fills them with data tied to the *existing* users,
// students and staff, so every sidebar page has something to render.
//
//   node --env-file=.env.local scripts/seed-social.mjs
//   (or:  npm run seed:social)
//
// Idempotent: only documents whose `_id` starts with `seed-` are replaced, so
// user-created content is never touched. Pass --reset to remove the seeded
// documents without re-inserting them.
// ============================================================================
import { MongoClient } from 'mongodb';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB || 'uniconnect';
if (!uri) {
  console.error('MONGODB_URI is not set. Run with: node --env-file=.env.local scripts/seed-social.mjs');
  process.exit(1);
}

const RESET_ONLY = process.argv.includes('--reset');
const SEED = 'seed-';
const now = Date.now();
const DAY = 86_400_000;
const at = (daysAgo, hour = 9, minute = 0) => {
  const d = new Date(now - daysAgo * DAY);
  d.setHours(hour, minute, 0, 0);
  return d.getTime();
};
const ahead = (days, hour = 9, minute = 0) => {
  const d = new Date(now + days * DAY);
  d.setHours(hour, minute, 0, 0);
  return d.getTime();
};
const initialsOf = (name) => {
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return (name || '??').slice(0, 2).toUpperCase();
};
const idSafe = (s) => String(s).replace(/[^a-z0-9]+/gi, '-').toLowerCase();
const seedId = (...parts) => `${SEED}${parts.map(idSafe).join('-')}`;

const client = new MongoClient(uri);
await client.connect();
const db = client.db(dbName);

// ---------------------------------------------------------------------------
// Index reconciliation
//
// These collections were first created with camelCase indexes from the legacy
// Spring schema. The Next.js API uses snake_case fields, so the old *unique*
// indexes (postId/userEmail etc.) treat every new row as `null` + `null` and
// reject the second like/registration ever written. Drop the legacy indexes and
// create the ones the current queries actually use.
// ---------------------------------------------------------------------------
const LEGACY_INDEXES = {
  posts: ['status_1_createdAt_-1', 'authorEmail_1'],
  postLikes: ['postId_1_userEmail_1'],
  postComments: ['postId_1_createdAt_1'],
  activities: ['createdAt_-1'],
  activityLikes: ['activityId_1_userEmail_1'],
  events: ['eventDate_-1'],
  eventRegistrations: ['eventId_1_userEmail_1'],
  conversations: ['lastMessageAt_-1'],
  chatMessages: ['conversationId_1_createdAt_1'],
  notifications: ['recipientEmail_1_createdAt_-1'],
  examResults: ['recipientEmail_1_createdAt_-1'],
};

for (const [name, indexes] of Object.entries(LEGACY_INDEXES)) {
  const col = db.collection(name);
  for (const index of indexes) {
    await col.dropIndex(index).catch(() => undefined);
  }
}

const INDEXES = [
  ['posts', { status: 1, created_at: -1 }],
  ['posts', { author_email: 1 }],
  ['postLikes', { post_id: 1, user_email: 1 }, { unique: true }],
  ['postLikes', { user_email: 1 }],
  ['postComments', { post_id: 1, created_at: 1 }],
  ['postShares', { post_id: 1 }],
  ['activities', { created_at: -1 }],
  ['activities', { author_email: 1 }],
  ['activityLikes', { activity_id: 1, user_email: 1 }, { unique: true }],
  ['activityComments', { activity_id: 1, created_at: 1 }],
  ['activityShares', { activity_id: 1 }],
  ['events', { event_date: 1 }],
  ['events', { created_by: 1 }],
  ['eventRegistrations', { event_id: 1, user_email: 1 }, { unique: true }],
  ['conversations', { participant_ids: 1 }],
  ['conversations', { last_message_at: -1 }],
  ['chatMessages', { conversation_id: 1, created_at: 1 }],
  ['chatMessages', { sender_email: 1 }],
  ['messageReads', { message_id: 1, reader_email: 1 }, { unique: true }],
  ['messageReads', { conversation_id: 1 }],
  ['notifications', { recipient_email: 1, created_at: -1 }],
  ['notifications', { recipient_role: 1, created_at: -1 }],
  ['examResults', { recipient_email: 1, created_at: -1 }],
  ['examResults', { batch_id: 1 }],
  ['examResults', { roll_number: 1 }],
  ['examResultBatches', { created_at: -1 }],
  ['examResultBatches', { status: 1 }],
  ['financeRecords', { record_date: -1 }],
  ['financeRecords', { type: 1, category: 1 }],
  ['userSettings', { userId: 1 }, { unique: true }],
];

for (const [name, key, options] of INDEXES) {
  await db.collection(name).createIndex(key, options ?? {}).catch((err) => {
    console.warn(`  index warning ${name} ${JSON.stringify(key)}: ${err.message}`);
  });
}

const SEED_COLLECTIONS = [
  'posts', 'postLikes', 'postComments', 'postShares',
  'activities', 'activityLikes', 'activityComments', 'activityShares',
  'events', 'eventRegistrations',
  'conversations', 'chatMessages', 'messageReads',
  'notifications',
  'examResults', 'examResultBatches',
  'financeRecords', 'userSettings',
];

for (const name of SEED_COLLECTIONS) {
  const res = await db.collection(name).deleteMany({ _id: { $regex: `^${SEED}` } });
  if (res.deletedCount) console.log(`  cleared ${res.deletedCount} seeded ${name}`);
}
if (RESET_ONLY) {
  console.log('Seeded social documents removed.');
  await client.close();
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Resolve real people
// ---------------------------------------------------------------------------
const users = await db.collection('users').find({ isActive: { $ne: false } }).toArray();
const students = await db.collection('students').find({}).toArray();
const staff = await db.collection('staff').find({}).toArray();
const studentByUser = new Map(students.map((s) => [s.userId, s]));
const staffByUser = new Map(staff.map((s) => [s.userId, s]));
const userByEmail = new Map(users.map((u) => [u.email.toLowerCase(), u]));

function person(email, fallbackName) {
  const u = userByEmail.get(String(email).toLowerCase());
  if (!u) return null;
  const s = studentByUser.get(u._id);
  const st = staffByUser.get(u._id);
  const name = s?.studentName || st?.staffName || fallbackName || email.split('@')[0];
  const role =
    u.roleName === 'SYSTEM_ADMIN'
      ? 'admin'
      : u.roleName === 'STUDENT'
        ? 'student'
        : (st?.unitName ?? '').toLowerCase().includes('student affair')
          ? 'student-affair'
          : 'lecturer';
  return {
    email: u.email,
    name,
    initials: initialsOf(name),
    role,
    userId: u._id,
    rollNo: s?.rollNo ?? null,
    studentId: s?._id ?? null,
    semesterNo: s?.semesterNo ?? null,
    majorCode: s?.majorCode ?? null,
    unitName: st?.unitName ?? null,
  };
}

const admin = person('nyiminyan0099@gmail.com', 'Mg Kyaw');
const lecturer = person('dawmya@gmail.com', 'Daw Mya');
const affair = person('kohtet@gmail.com', 'Ko Htet');
const student = person('kyawkyaw100@gmail.com', 'Kyaw Kyaw');

if (!admin || !lecturer || !affair || !student) {
  console.error('The demo accounts are missing — run `npm run seed` first.');
  await client.close();
  process.exit(1);
}

const studentPeople = students
  .map((s) => person(users.find((u) => u._id === s.userId)?.email ?? '', s.studentName))
  .filter(Boolean)
  .sort((a, b) => a.rollNo.localeCompare(b.rollNo));
const staffPeople = staff
  .map((s) => person(users.find((u) => u._id === s.userId)?.email ?? '', s.staffName))
  .filter(Boolean);

const pickStudents = (count, offset = 0) =>
  studentPeople.slice(offset, offset + count);

const TAG = {
  announcement: { label: 'Announcement', color: 'badge-info', emoji: '📢' },
  lostfound: { label: 'Lost & Found', color: 'badge-warning', emoji: '🔍' },
  event: { label: 'Event', color: 'badge-success', emoji: '🎉' },
  general: { label: 'General', color: 'badge-ghost', emoji: '💬' },
};

// ---------------------------------------------------------------------------
// Local demo media (served through the authenticated /api/files route)
// ---------------------------------------------------------------------------
const UPLOAD_ROOT = path.resolve(process.cwd(), process.env.UPLOAD_DIR || 'uploads');
const MEDIA_DIR = path.join(UPLOAD_ROOT, 'seed-media');
await fs.mkdir(MEDIA_DIR, { recursive: true });

function poster(file, title, subtitle, from, to, accent) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="675" viewBox="0 0 1200 675">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${from}"/>
      <stop offset="1" stop-color="${to}"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="675" fill="url(#g)"/>
  <circle cx="1010" cy="120" r="190" fill="#ffffff" opacity="0.08"/>
  <circle cx="160" cy="600" r="240" fill="#ffffff" opacity="0.07"/>
  <rect x="70" y="440" width="86" height="8" rx="4" fill="${accent}"/>
  <text x="70" y="360" font-family="Segoe UI, Arial, sans-serif" font-size="58" font-weight="700" fill="#ffffff">${esc(title)}</text>
  <text x="70" y="415" font-family="Segoe UI, Arial, sans-serif" font-size="26" fill="#ffffff" opacity="0.85">${esc(subtitle)}</text>
  <text x="70" y="610" font-family="Segoe UI, Arial, sans-serif" font-size="20" fill="#ffffff" opacity="0.7">University of Computer Studies, Yangon</text>
</svg>`;
  return fs.writeFile(path.join(MEDIA_DIR, file), svg, 'utf8');
}

await Promise.all([
  poster('activity-library.svg', 'New reading corner', 'Second floor, Central Library', '#0f766e', '#134e4a', '#5eead4'),
  poster('activity-football.svg', 'Inter-faculty football', 'Main sports ground', '#1d4ed8', '#312e81', '#93c5fd'),
  poster('activity-community.svg', 'Community clean-up', 'Campus-wide volunteer day', '#b45309', '#7c2d12', '#fcd34d'),
  poster('event-sports.svg', 'Football Tournament', 'Friday, 3:00 PM — Main ground', '#065f46', '#064e3b', '#6ee7b7'),
  poster('event-workshop.svg', 'AI Workshop', 'Hands-on with modern tooling', '#1e3a8a', '#172554', '#93c5fd'),
  poster('event-cultural.svg', 'Cultural Night', 'Music, dance and food stalls', '#9d174d', '#500724', '#f9a8d4'),
  poster('event-career.svg', 'Career Fair', 'Meet 30+ partner companies', '#4338ca', '#1e1b4b', '#a5b4fc'),
]);

// A minimal, valid one-page PDF (used for the seeded exam results).
function makePdf(lines) {
  const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  let y = 780;
  let content = '';
  for (const line of lines) {
    const size = line.size ?? 12;
    const font = line.bold ? 'F2' : 'F1';
    content += `BT /${font} ${size} Tf 60 ${y} Td (${esc(line.text)}) Tj ET\n`;
    y -= line.gap ?? size + 10;
  }
  const objects = [];
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = '<< /Type /Pages /Kids [3 0 R] /Count 1 >>';
  objects[3] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R /F2 6 0 R >> >> /Contents 5 0 R >>';
  objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  objects[5] = `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}endstream`;
  objects[6] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>';

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (let i = 1; i < objects.length; i += 1) {
    offsets[i] = Buffer.byteLength(pdf, 'latin1');
    pdf += `${i} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let i = 1; i < objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

// ---------------------------------------------------------------------------
// Posts (feed + announcements + lost & found all read this one collection)
// ---------------------------------------------------------------------------
const postDefs = [
  {
    key: 'welcome',
    author: admin,
    days: 10,
    hour: 8,
    tags: [TAG.announcement],
    content:
      'Welcome back, everyone! Semester 2 of the 2026–2027 academic year begins on 24 November. Please check your timetable in the app before Monday and make sure your registration is complete. #announcement',
    likers: pickStudents(9),
    comments: [
      [pickStudents(1, 12)[0], 'Thank you! Will the lab timetable be updated too?'],
      [affair, 'Yes — lab rooms are being finalised this week.'],
    ],
  },
  {
    key: 'library-hours',
    author: affair,
    days: 8,
    hour: 10,
    tags: [TAG.announcement],
    content:
      'The Central Library will stay open until 8:00 PM from 23 November to 11 December for midterm revision. Group study rooms can be booked at the front desk. #announcement',
    likers: pickStudents(7, 3),
    comments: [[pickStudents(1, 20)[0], 'This is very helpful, thank you!']],
  },
  {
    key: 'midterm-timetable',
    author: admin,
    days: 6,
    hour: 9,
    tags: [TAG.announcement],
    content:
      'The midterm examination timetable for Semester 2 is now published. Exams run from 7 to 18 December. Please arrive 15 minutes early with your student ID. #announcement',
    likers: pickStudents(11, 5),
    comments: [
      [pickStudents(1, 30)[0], 'Is the Data Structures exam in Hall A or B?'],
      [admin, 'Hall A — the room is listed on your timetable.'],
    ],
  },
  {
    key: 'scholarship',
    author: affair,
    days: 4,
    hour: 11,
    tags: [TAG.announcement],
    content:
      'Applications for the 2026–2027 merit scholarship are open until 15 December. Eligible students need a GPA of 3.5 or above. Forms are available at the Student Affairs office. #announcement',
    likers: pickStudents(6, 8),
    comments: [],
  },
  {
    key: 'lost-id',
    author: student,
    days: 9,
    hour: 13,
    tags: [TAG.lostfound],
    content:
      'Lost my student ID card (UCSTGO-1001) somewhere between the cafeteria and Lecture Hall B yesterday afternoon. If you find it, please hand it to the Student Affairs office. #lostfound',
    itemStatus: 'lost',
    itemLocation: 'Cafeteria',
    likers: pickStudents(4, 2),
    comments: [[pickStudents(1, 15)[0], 'I saw a card near the notice board — I will check.']],
  },
  {
    key: 'found-umbrella',
    author: pickStudents(1, 4)[0],
    days: 7,
    hour: 16,
    tags: [TAG.lostfound],
    content:
      'Found a black umbrella with a wooden handle in Lecture Hall B after the 10 AM lecture. It is with the CS Building reception. #lostfound',
    itemStatus: 'found',
    itemLocation: 'CS Building',
    likers: pickStudents(5, 6),
    comments: [],
  },
  {
    key: 'lost-bottle',
    author: pickStudents(1, 7)[0],
    days: 3,
    hour: 12,
    tags: [TAG.lostfound],
    content:
      'Lost a blue 1L water bottle covered in stickers, probably in the library on Tuesday. Please message me if you have seen it. #lostfound',
    itemStatus: 'lost',
    itemLocation: 'Library',
    likers: pickStudents(3, 10),
    comments: [],
  },
  {
    key: 'lost-wallet',
    author: pickStudents(1, 9)[0],
    days: 0.5,
    hour: 11,
    tags: [TAG.lostfound],
    content:
      'Lost a brown leather wallet near the main gate this morning. It contains my student card and a library card. Please hand it to the guard house if found. #lostfound',
    itemStatus: 'lost',
    itemLocation: 'Main Gate',
    status: 'pending_review',
    likers: [],
    comments: [],
  },
  {
    key: 'assignment-deadline',
    author: lecturer,
    days: 5,
    hour: 15,
    tags: [TAG.general],
    content:
      'Reminder: Assignment 2 for Data Structures is due Friday at 5 PM. Submit through the course portal — late submissions lose 10% per day. #general',
    likers: pickStudents(8, 1),
    comments: [[pickStudents(1, 9)[0], 'Will the submission portal stay open until midnight?']],
  },
  {
    key: 'football',
    author: admin,
    days: 2,
    hour: 10,
    tags: [TAG.event],
    content:
      'Inter-faculty football tournament this Friday at 3 PM on the main ground. Come and support your faculty — free entry for all students! #event',
    likers: pickStudents(12, 4),
    comments: [[pickStudents(1, 22)[0], 'CS team is ready ⚽']],
  },
  {
    key: 'study-group',
    author: student,
    days: 1,
    hour: 18,
    tags: [TAG.general],
    content:
      'Looking for classmates to join a Data Structures study group. We meet in the library every Wednesday at 4 PM. Message me if you are interested! #general',
    likers: pickStudents(5, 14),
    comments: [
      [pickStudents(1, 25)[0], 'Count me in!'],
      [pickStudents(1, 26)[0], 'Same here — see you Wednesday.'],
    ],
  },
  {
    key: 'office-hours',
    author: lecturer,
    days: 2,
    hour: 8,
    tags: [TAG.general],
    content:
      'My office hours this week move to Thursday 2–4 PM (room 204). If you cannot make it, send me an email and we will arrange another time. #general',
    likers: pickStudents(4, 18),
    comments: [],
  },
  {
    key: 'counselling',
    author: affair,
    days: 1,
    hour: 9,
    tags: [TAG.general],
    content:
      'Free and confidential counselling sessions are available every Wednesday from 1 to 4 PM at the Student Affairs office. No appointment is needed. #general',
    likers: pickStudents(6, 20),
    comments: [],
  },
];

const posts = [];
const postLikes = [];
const postComments = [];
for (const def of postDefs) {
  const id = seedId('post', def.key);
  const createdAt = at(def.days, def.hour);
  const comments = def.comments.map(([author, text], i) => {
    const cid = seedId('comment', def.key, i + 1);
    return {
      _id: cid,
      id: cid,
      post_id: id,
      author_email: author.email,
      author_name: author.name,
      author_initials: author.initials,
      content: text,
      created_at: createdAt + (i + 1) * 45 * 60_000,
      updated_at: createdAt + (i + 1) * 45 * 60_000,
      deleted_at: null,
    };
  });
  posts.push({
    _id: id,
    id,
    author_email: def.author.email,
    author_name: def.author.name,
    author_initials: def.author.initials,
    author_role: def.author.role,
    content: def.content,
    image: null,
    video_url: null,
    tags: def.tags,
    status: def.status ?? 'approved',
    ai_flags: null,
    moderation_note: null,
    created_at: createdAt,
    updated_at: createdAt,
    likes_count: def.likers.length,
    comments_count: comments.length,
    shares_count: 0,
    item_status: def.itemStatus ?? null,
    item_location: def.itemLocation ?? null,
  });
  for (const liker of def.likers) {
    const lid = seedId('like', def.key, liker.email);
    postLikes.push({ _id: lid, id: lid, post_id: id, user_email: liker.email, created_at: createdAt + 20 * 60_000 });
  }
  postComments.push(...comments);
}

await db.collection('posts').insertMany(posts);
if (postLikes.length) await db.collection('postLikes').insertMany(postLikes);
if (postComments.length) await db.collection('postComments').insertMany(postComments);
console.log(`  posts                     ${posts.length} (+${postLikes.length} likes, ${postComments.length} comments)`);

// ---------------------------------------------------------------------------
// Activities (photo/text) + likes + comments
// ---------------------------------------------------------------------------
const activityDefs = [
  {
    key: 'orientation',
    author: admin,
    kind: 'text',
    days: 8,
    caption:
      'Orientation week wrapped up with more than 400 new students joining the faculty. Welcome to the UniConnect family!',
    likers: pickStudents(10),
    comments: [[pickStudents(1, 3)[0], 'So excited to be here!']],
  },
  {
    key: 'library-corner',
    author: affair,
    kind: 'photo',
    media: '/api/files/seed-media/activity-library.svg',
    days: 6,
    caption: 'The new reading corner on the second floor of the Central Library is now open.',
    likers: pickStudents(8, 2),
    comments: [[pickStudents(1, 6)[0], 'It looks great — very quiet too.']],
  },
  {
    key: 'football-warmup',
    author: admin,
    kind: 'photo',
    media: '/api/files/seed-media/activity-football.svg',
    days: 4,
    caption: 'Teams warming up for the inter-faculty tournament this Friday. See you on the main ground!',
    likers: pickStudents(14, 5),
    comments: [
      [pickStudents(1, 11)[0], 'CT team all the way!'],
      [pickStudents(1, 12)[0], 'What time is kick-off?'],
    ],
  },
  {
    key: 'ai-workshop',
    author: lecturer,
    kind: 'text',
    days: 3,
    caption:
      'Great turnout at today’s AI workshop — 60 students stayed until the very end to build their first retrieval-augmented demo.',
    likers: pickStudents(9, 7),
    comments: [],
  },
  {
    key: 'cleanup',
    author: affair,
    kind: 'photo',
    media: '/api/files/seed-media/activity-community.svg',
    days: 2,
    caption: 'Community clean-up day: 120 volunteers, 40 bags of litter and a much greener campus.',
    likers: pickStudents(7, 13),
    comments: [[pickStudents(1, 17)[0], 'Proud of everyone who joined!']],
  },
  {
    key: 'exam-prep',
    author: affair,
    kind: 'text',
    days: 1,
    caption: 'Midterm preparation sessions start next week in Hall B. Bring your questions and your notes.',
    likers: pickStudents(6, 19),
    comments: [],
  },
];

const activities = [];
const activityLikes = [];
const activityComments = [];
for (const def of activityDefs) {
  const id = seedId('activity', def.key);
  const createdAt = at(def.days, 14);
  const comments = def.comments.map(([author, text], i) => {
    const cid = seedId('activity-comment', def.key, i + 1);
    return {
      _id: cid,
      id: cid,
      activity_id: id,
      author_email: author.email,
      author_name: author.name,
      author_initials: author.initials,
      content: text,
      created_at: createdAt + (i + 1) * 30 * 60_000,
      updated_at: createdAt + (i + 1) * 30 * 60_000,
    };
  });
  activities.push({
    _id: id,
    id,
    author_email: def.author.email,
    author_name: def.author.name,
    author_initials: def.author.initials,
    author_role: def.author.role,
    kind: def.kind,
    caption: def.caption,
    media_url: def.media ?? null,
    created_at: createdAt,
    likes_count: def.likers.length,
    comments_count: comments.length,
    shares_count: 0,
  });
  for (const liker of def.likers) {
    const lid = seedId('activity-like', def.key, liker.email);
    activityLikes.push({ _id: lid, id: lid, activity_id: id, user_email: liker.email, created_at: createdAt + 15 * 60_000 });
  }
  activityComments.push(...comments);
}

await db.collection('activities').insertMany(activities);
if (activityLikes.length) await db.collection('activityLikes').insertMany(activityLikes);
if (activityComments.length) await db.collection('activityComments').insertMany(activityComments);
console.log(`  activities                ${activities.length} (+${activityLikes.length} likes, ${activityComments.length} comments)`);

// ---------------------------------------------------------------------------
// Events + registrations
// ---------------------------------------------------------------------------
const eventDefs = [
  {
    key: 'football-tournament',
    author: admin,
    title: 'Inter-Faculty Football Tournament',
    description: 'Eight faculty teams, one trophy. Come and support your classmates — free entry for students and staff.',
    location: 'Main Sports Ground',
    days: 4,
    hour: 15,
    category: 'Sports',
    max: 150,
    image: '/api/files/seed-media/event-sports.svg',
    visibility: 'public',
    registrations: 14,
  },
  {
    key: 'ai-workshop',
    author: admin,
    title: 'Hands-on AI Workshop',
    description: 'Build a retrieval-augmented assistant in two hours. Laptops provided; basic Python recommended.',
    location: 'Computer Lab 3',
    days: 7,
    hour: 13,
    category: 'Academic',
    max: 60,
    image: '/api/files/seed-media/event-workshop.svg',
    visibility: 'public',
    registrations: 12,
  },
  {
    key: 'cultural-night',
    author: affair,
    title: 'Cultural Night 2026',
    description: 'Music, dance, poetry and food stalls from every faculty. Performances start at 6 PM.',
    location: 'University Auditorium',
    days: 12,
    hour: 18,
    category: 'Cultural',
    max: 400,
    image: '/api/files/seed-media/event-cultural.svg',
    visibility: 'public',
    registrations: 18,
  },
  {
    key: 'career-fair',
    author: admin,
    title: 'Annual Career Fair',
    description: 'Meet more than 30 partner companies, polish your CV and sit on-site interviews.',
    location: 'Convocation Hall',
    days: 20,
    hour: 9,
    category: 'Academic',
    max: 300,
    image: '/api/files/seed-media/event-career.svg',
    visibility: 'public',
    registrations: 16,
  },
  {
    key: 'charity-run',
    author: affair,
    title: 'Charity Fun Run',
    description: '5 km around campus to raise funds for the student hardship fund. Registration includes a T-shirt.',
    location: 'Campus Loop',
    days: 30,
    hour: 7,
    category: 'Sports',
    max: 200,
    image: null,
    visibility: 'public',
    registrations: 10,
  },
  {
    key: 'council-meeting',
    author: admin,
    title: 'Student Council Planning Meeting',
    description: 'Closed planning session for faculty representatives. Agenda shared by email.',
    location: 'Meeting Room 2',
    days: 9,
    hour: 16,
    category: 'Other',
    max: 30,
    image: null,
    visibility: 'private',
    registrations: 6,
  },
];

const events = [];
const eventRegistrations = [];
for (const def of eventDefs) {
  const id = seedId('event', def.key);
  const createdAt = at(5, 10);
  events.push({
    _id: id,
    id,
    title: def.title,
    description: def.description,
    location: def.location,
    event_date: ahead(def.days, def.hour),
    category: def.category,
    max_attendees: def.max,
    image_url: def.image,
    visibility: def.visibility,
    created_by: def.author.email,
    created_by_name: def.author.name,
    created_at: createdAt,
  });
  for (const personRow of pickStudents(def.registrations, def.key.length)) {
    const rid = seedId('registration', def.key, personRow.email);
    eventRegistrations.push({
      _id: rid,
      id: rid,
      event_id: id,
      user_email: personRow.email,
      user_name: personRow.name,
      created_at: createdAt + 60 * 60_000,
    });
  }
}

await db.collection('events').insertMany(events);
if (eventRegistrations.length) await db.collection('eventRegistrations').insertMany(eventRegistrations);
console.log(`  events                    ${events.length} (+${eventRegistrations.length} registrations)`);

// ---------------------------------------------------------------------------
// Conversations + messages + reads
// ---------------------------------------------------------------------------
const conversations = [];
const chatMessages = [];
const messageReads = [];

function addConversation({ key, participants, status = 'active', requestedBy, groupName = null, messages, unreadFor = null, pending = false }) {
  const id = seedId('conv', key);
  const sortedIds = participants.map((p) => p.email).sort();
  const meta = groupName
    ? [
        { email: '__GROUP__', name: groupName, initials: initialsOf(groupName) },
        ...participants.map((p) => ({ email: p.email, name: p.name, initials: p.initials })),
      ]
    : participants.map((p) => ({ email: p.email, name: p.name, initials: p.initials }));

  const base = pending ? at(2, 11) : at(6, 9);
  let lastAt = base;
  const unreadMap = {};
  const unreadTail = unreadFor ? (unreadFor.count ?? 1) : 0;

  const built = messages.map((m, i) => {
    const mid = seedId('msg', key, i + 1);
    const createdAt = base + i * 11 * 60_000;
    lastAt = createdAt;
    const isUnread = unreadTail > 0 && i >= messages.length - unreadTail;
    if (isUnread && unreadFor) unreadMap[unreadFor.email] = (unreadMap[unreadFor.email] ?? 0) + 1;
    return {
      _id: mid,
      id: mid,
      conversation_id: id,
      sender_email: m.from.email,
      sender_name: m.from.name,
      content: m.text,
      is_read: !isUnread,
      created_at: createdAt,
    };
  });

  for (const msg of built) {
    if (!msg.is_read) continue;
    for (const p of participants) {
      if (p.email === msg.sender_email) continue;
      const rid = seedId('read', key, msg.id, p.email);
      messageReads.push({
        _id: rid,
        id: rid,
        conversation_id: id,
        message_id: msg.id,
        reader_email: p.email,
        read_at: msg.created_at + 5 * 60_000,
      });
    }
  }

  conversations.push({
    _id: id,
    id,
    participant_ids: sortedIds,
    status,
    requested_by: requestedBy?.email ?? null,
    blocked_by: null,
    participant_meta: meta,
    preview: built.length ? built[built.length - 1].content.slice(0, 140) : null,
    unread_map: unreadMap,
    hidden_map: {},
    created_at: base,
    last_message_at: lastAt,
  });
  chatMessages.push(...built);
}

const aung = pickStudents(1, 1)[0];
const min = pickStudents(1, 2)[0];

addConversation({
  key: 'admin-lecturer',
  participants: [admin, lecturer],
  requestedBy: admin,
  messages: [
    { from: admin, text: 'Good morning Daw Mya — could you review the Semester 2 timetable before Friday?' },
    { from: lecturer, text: 'Good morning. Yes, I will check the lab allocations this afternoon.' },
    { from: admin, text: 'Thank you. The midterm timetable is already published, so please flag any clashes.' },
    { from: lecturer, text: 'Noted — I will send you the list of clashes by Thursday.' },
  ],
});

addConversation({
  key: 'admin-student',
  participants: [admin, student],
  requestedBy: student,
  messages: [
    { from: student, text: 'Hello, I submitted a lost ID report yesterday. Is there any update?' },
    { from: admin, text: 'Hi Kyaw Kyaw — Student Affairs has the card. You can collect it tomorrow morning.' },
    { from: student, text: 'That is great news, thank you so much!' },
  ],
  unreadFor: { email: admin.email, count: 1 },
});

addConversation({
  key: 'lecturer-student',
  participants: [lecturer, student],
  requestedBy: student,
  messages: [
    { from: student, text: 'Daw Mya, could I get an extension on Assignment 2? I was sick last week.' },
    { from: lecturer, text: 'Please send me a medical certificate and I will approve two extra days.' },
    { from: lecturer, text: 'Also, remember the study group meets on Wednesday at 4 PM.' },
  ],
  unreadFor: { email: student.email, count: 1 },
});

addConversation({
  key: 'student-student',
  participants: [student, aung],
  requestedBy: student,
  messages: [
    { from: aung, text: 'Are you joining the Data Structures study group tomorrow?' },
    { from: student, text: 'Yes — I will bring the past papers.' },
  ],
});

addConversation({
  key: 'study-group',
  participants: [lecturer, student, aung, min],
  requestedBy: lecturer,
  groupName: 'CS Semester 2 Study Group',
  messages: [
    { from: lecturer, text: 'Welcome everyone! We will meet in the library every Wednesday at 4 PM.' },
    { from: student, text: 'Thanks! I have uploaded the first set of past papers.' },
    { from: lecturer, text: 'Please review chapters 4 and 5 before the next session.' },
  ],
  unreadFor: { email: min.email, count: 1 },
});

addConversation({
  key: 'pending-request',
  participants: [pickStudents(1, 3)[0], lecturer],
  requestedBy: pickStudents(1, 3)[0],
  status: 'pending',
  pending: true,
  messages: [],
});

await db.collection('conversations').insertMany(conversations);
if (chatMessages.length) await db.collection('chatMessages').insertMany(chatMessages);
if (messageReads.length) await db.collection('messageReads').insertMany(messageReads);
console.log(`  conversations             ${conversations.length} (+${chatMessages.length} messages, ${messageReads.length} reads)`);

// ---------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------
const examBatchId = seedId('batch', 'midterm-2026-2027');
const notificationDefs = [
  [admin, 'moderation', 'A new Lost & Found report is awaiting moderation', { post_id: seedId('post', 'lost-wallet'), read: false, days: 0.2 }],
  [admin, 'event', 'New event registration activity for the AI Workshop', { read: true, days: 2 }],
  [student, 'exam-result', 'Your Midterm results (Semester 2, 2026-2027) have been published!', { read: false, days: 0.5 }],
  [student, 'event', 'Reminder: Inter-Faculty Football Tournament starts Friday at 3 PM', { read: false, days: 1 }],
  [student, 'message', 'New message from Daw Mya', { conversation_id: seedId('conv', 'lecturer-student'), read: false, days: 0.1 }],
  [student, 'like', 'Aung Aung liked your post', { post_id: seedId('post', 'study-group'), read: true, days: 1.5 }],
  [lecturer, 'message', 'New message from Mg Kyaw', { conversation_id: seedId('conv', 'admin-lecturer'), read: true, days: 2.5 }],
  [lecturer, 'event', 'New event: Hands-on AI Workshop', { read: false, days: 2 }],
  [affair, 'moderation', 'New Lost & Found post awaiting moderation', { post_id: seedId('post', 'lost-bottle'), read: false, days: 1 }],
  [affair, 'event', 'Cultural Night 2026 has been published', { read: true, days: 2.5 }],
];

const notifications = notificationDefs.map(([recipient, type, message, extra], i) => {
  const id = seedId('notification', i + 1);
  return {
    _id: id,
    id,
    recipient_email: recipient.email,
    recipient_role: null,
    type,
    message,
    read: extra.read,
    created_at: at(extra.days, 12),
    post_id: extra.post_id ?? null,
    activity_id: null,
    conversation_id: extra.conversation_id ?? null,
    actor_email: i % 2 === 0 ? student.email : admin.email,
    actor_name: i % 2 === 0 ? student.name : admin.name,
  };
});

// Two role-targeted notices (visible to every student / lecturer).
notifications.push(
  {
    _id: seedId('notification', 'role-student'),
    id: seedId('notification', 'role-student'),
    recipient_email: null,
    recipient_role: 'student',
    type: 'announcement',
    message: 'Midterm examination timetable published — exams run 7–18 December',
    read: false,
    created_at: at(2, 9),
    post_id: seedId('post', 'midterm-timetable'),
    activity_id: null,
    conversation_id: null,
    actor_email: admin.email,
    actor_name: admin.name,
  },
  {
    _id: seedId('notification', 'role-lecturer'),
    id: seedId('notification', 'role-lecturer'),
    recipient_email: null,
    recipient_role: 'lecturer',
    type: 'event',
    message: 'Career Fair registrations are now open for all faculties',
    read: false,
    created_at: at(1.5, 9),
    post_id: null,
    activity_id: null,
    conversation_id: null,
    actor_email: admin.email,
    actor_name: admin.name,
  },
);

await db.collection('notifications').insertMany(notifications);
console.log(`  notifications             ${notifications.length}`);

// ---------------------------------------------------------------------------
// Exam results (one published Midterm batch + PDFs for five students)
// ---------------------------------------------------------------------------
const batchId = examBatchId;
const batchCreatedAt = at(1, 10);
await db.collection('examResultBatches').insertOne({
  _id: batchId,
  id: batchId,
  exam_type: 'Midterm',
  semester: '2',
  academic_year: '2026-2027',
  total_files: 5,
  status: 'PUBLISHED',
  created_by: admin.email,
  created_at: batchCreatedAt,
});

const examStudents = pickStudents(5);
const examResults = [];
for (const [index, s] of examStudents.entries()) {
  const semester = '2';
  const year = '2026-2027';
  const fileName = `${s.rollNo}_exam_result.pdf`;
  const storagePath = `exam-results/${year}/${semester}/${fileName}`;
  const full = path.join(UPLOAD_ROOT, storagePath);
  await fs.mkdir(path.dirname(full), { recursive: true });
  const grades = [
    ['Data Structures', 'A', '92'],
    ['Database Systems', 'A-', '88'],
    ['Computer Networks', 'B+', '84'],
    ['Software Engineering', 'A', '90'],
    ['Mathematics for Computing', 'B+', '83'],
  ];
  const pdf = makePdf([
    { text: 'University of Computer Studies, Yangon', size: 18, bold: true, gap: 26 },
    { text: `Midterm Examination Result — ${year}`, size: 14, bold: true, gap: 30 },
    { text: `Student: ${s.name}` },
    { text: `Roll number: ${s.rollNo}` },
    { text: `Major: ${s.majorCode ?? 'CS'}    Semester: ${semester}` },
    { text: '', gap: 12 },
    { text: 'Course                              Grade     Marks', bold: true, gap: 22 },
    ...grades.map(([course, grade, marks]) => ({
      text: `${course.padEnd(34, ' ')} ${grade.padEnd(9, ' ')} ${marks}`,
      gap: 18,
    })),
    { text: '', gap: 12 },
    { text: 'This is a computer-generated result. Contact the examination office for any queries.', size: 10 },
    { text: `Issued: ${new Date(batchCreatedAt).toLocaleDateString('en-GB')}`, size: 10 },
  ]);
  await fs.writeFile(full, pdf);

  const rid = seedId('exam-result', s.rollNo);
  examResults.push({
    _id: rid,
    id: rid,
    user_id: s.userId,
    student_id: s.studentId,
    recipient_email: s.email,
    roll_number: s.rollNo,
    year,
    semester,
    file_name: fileName,
    file_url: `/api/files/${storagePath}`,
    storage_path: storagePath,
    student_name: s.name,
    batch_id: batchId,
    created_at: batchCreatedAt + index * 60_000,
  });
}
await db.collection('examResults').insertMany(examResults);
console.log(`  exam results              ${examResults.length} (1 batch)`);

// ---------------------------------------------------------------------------
// Finance records
// ---------------------------------------------------------------------------
const financeDefs = [
  ['Semester 2 tuition fees', 'income', 'Tuition', 185_000_000, 45, 'INV-2026-1001', 'Tuition collected from 254 students.'],
  ['Government infrastructure grant', 'income', 'Grants', 60_000_000, 60, 'GRANT-2026-07', 'Annual teaching and lab grant.'],
  ['Laboratory fees', 'income', 'Tuition', 12_500_000, 30, 'INV-2026-1042', 'Semester 2 lab fees.'],
  ['Alumni association donation', 'income', 'Grants', 8_000_000, 12, 'DON-2026-03', 'Donation for the student hardship fund.'],
  ['Staff salaries — November', 'expense', 'Salaries', 96_000_000, 40, 'PAY-2026-11', 'Academic and administrative staff.'],
  ['Campus maintenance', 'expense', 'Facilities', 14_200_000, 25, 'PO-2026-311', 'Repairs to Lecture Hall B and the library roof.'],
  ['New lab computers (20 units)', 'expense', 'Equipment', 22_500_000, 18, 'PO-2026-287', 'Computer Lab 3 refresh.'],
  ['Library journal subscriptions', 'expense', 'Library', 6_800_000, 14, 'PO-2026-295', 'Digital journals and databases.'],
  ['Electricity and water — November', 'expense', 'Utilities', 4_300_000, 7, 'UTIL-2026-11', 'Monthly campus utilities.'],
  ['Inter-faculty sports tournament', 'expense', 'Events', 3_200_000, 3, 'EVT-2026-018', 'Kit, referees and medical cover.'],
];

const financeRecords = financeDefs.map(([title, type, category, amount, daysAgo, reference, description], i) => {
  const id = seedId('finance', i + 1);
  const createdAt = at(daysAgo, 10);
  return {
    _id: id,
    id,
    title,
    type,
    category,
    amount,
    currency: 'MMK',
    record_date: createdAt,
    reference,
    description,
    created_by: admin.email,
    created_by_name: admin.name,
    created_at: createdAt,
    updated_at: createdAt,
  };
});
await db.collection('financeRecords').insertMany(financeRecords);
console.log(`  finance records           ${financeRecords.length}`);

// ---------------------------------------------------------------------------
// Saved settings for the demo accounts
// ---------------------------------------------------------------------------
const settingsDefs = [
  [admin, { push: true, emailDigest: true, messageAlerts: true, eventReminders: true }, '+95 9 770 123 456', 'System administrator for the UniConnect campus platform.'],
  [student, { push: true, emailDigest: false, messageAlerts: true, eventReminders: true }, '+95 9 771 234 567', 'Computer Science student, semester 2.'],
  [lecturer, { push: true, emailDigest: true, messageAlerts: true, eventReminders: false }, '+95 9 772 345 678', 'Lecturer at the Faculty of Computer Science.'],
  [affair, { push: true, emailDigest: false, messageAlerts: true, eventReminders: true }, '+95 9 773 456 789', 'Student Affairs Office.'],
];
await db.collection('userSettings').insertMany(settingsDefs.map(([personRow, notifications, phone, bio]) => ({
  _id: seedId('settings', personRow.email),
  userId: personRow.userId,
  email: personRow.email,
  notifications,
  profile: { phone, bio },
  updated_at: now,
})));
console.log(`  user settings             ${settingsDefs.length}`);

await client.close();
console.log('\nSocial seed complete.');
