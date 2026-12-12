// ============================================================================
// UniConnect — MongoDB seed.
//
// Ports the data the old Spring DataInitializer / DevDataInitializer and the
// SQL curriculum seed produced, into the single Mongo database.
//
//   node --env-file=.env.local scripts/seed.mjs
//   (or:  npm run seed)
//
// Idempotent: collections are upserted by stable natural-key `_id`s, so it can
// be re-run safely. Pass --reset to drop the seeded collections first.
// ============================================================================
import { MongoClient } from 'mongodb';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { syntheticGender } from './student-gender.mjs';

const uri = process.env.MONGODB_URI;
const dbName = process.env.MONGODB_DB || 'uniconnect';
if (!uri) {
  console.error('MONGODB_URI is not set. Run with: node --env-file=.env.local scripts/seed.mjs');
  process.exit(1);
}

const RESET = process.argv.includes('--reset');
const rand = () => randomUUID();
const now = () => new Date();

const client = new MongoClient(uri);
await client.connect();
const db = client.db(dbName);

const COLLECTIONS = [
  'roles', 'users', 'organizationalUnits', 'positions', 'staff',
  'staffPositionAssignments', 'majors', 'semesters', 'sections',
  'academicTerms', 'students', 'courses', 'courseMeetingRequirements',
  'timeSlots', 'rooms', 'teachingAssignments', 'teachingAssignmentGroups',
  'generationSessions', 'classSchedules', 'classSessions', 'attendance',
  'timetableLobbies', 'examTypes', 'resultBatches', 'examResultDocuments',
];

if (RESET) {
  for (const c of COLLECTIONS) {
    await db.collection(c).deleteMany({});
  }
  console.log('Cleared seeded collections.');
}

const upsert = async (name, docs, key = '_id') => {
  if (docs.length === 0) return;
  const ops = docs.map((d) => {
    const { _id, ...rest } = d;
    // When filtering on a natural key (not _id), the generated _id must only be
    // written on insert — Mongo treats _id as immutable on update.
    const update =
      key === '_id'
        ? { $set: rest }
        : { $set: rest, $setOnInsert: { _id } };
    return { updateOne: { filter: { [key]: d[key] }, update, upsert: true } };
  });
  const res = await db.collection(name).bulkWrite(ops, { ordered: false });
  console.log(`  ${name.padEnd(26)} ${res.upsertedCount} inserted, ${res.modifiedCount} updated`);
};

// ---------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------
await upsert('roles', [
  { _id: 'SYSTEM_ADMIN', roleName: 'SYSTEM_ADMIN', description: 'System administrator with full access' },
  { _id: 'STAFF', roleName: 'STAFF', description: 'Staff member with administrative access' },
  { _id: 'STUDENT', roleName: 'STUDENT', description: 'Student user' },
]);

// ---------------------------------------------------------------------------
// Organizational units
// ---------------------------------------------------------------------------
const UNIT_DEFS = [
  ['FCS', 'Faculty of Computer Science', 'ACADEMIC'],
  ['FCST', 'Faculty of Computer Systems and Technologies', 'ACADEMIC'],
  ['FIS', 'Faculty of Information Science', 'ACADEMIC'],
  ['ITSM', 'Department of Information Technologies Support and Maintenance', 'ACADEMIC'],
  ['FC', 'Faculty of Computing', 'ACADEMIC'],
  ['DNL', 'Department of Natural Language', 'ACADEMIC'],
  ['DNS', 'Department of Natural Science', 'ACADEMIC'],
  ['ADMIN', 'Department of Administration', 'ADMINISTRATIVE'],
  ['FINANCE', 'Department of Finance', 'ADMINISTRATIVE'],
  ['STUDENT_AFFAIRS', 'Department of Student Affairs', 'ADMINISTRATIVE'],
];
const unitsByCode = new Map();
const unitsByName = new Map();
for (const [unitCode, unitName, unitType] of UNIT_DEFS) {
  const _id = rand();
  const doc = { _id, unitCode, unitName, unitType, description: null };
  unitsByCode.set(unitCode, doc);
  unitsByName.set(unitName, doc);
}
await upsert('organizationalUnits', [...unitsByCode.values()], 'unitCode');
// Re-read to get canonical ids (so re-runs resolve to the existing rows).
for (const code of unitsByCode.keys()) {
  const existing = await db.collection('organizationalUnits').findOne({ unitCode: code });
  unitsByCode.set(code, existing);
  unitsByName.set(existing.unitName, existing);
}
const unitByName = (name) => unitsByName.get(name);
const unitByCode = (code) => unitsByCode.get(code);

// ---------------------------------------------------------------------------
// Semesters, sections, majors, academic term
// ---------------------------------------------------------------------------
const semesters = [];
for (let n = 1; n <= 8; n++) {
  semesters.push({ _id: `semester-${n}`, semesterNo: n });
}
await upsert('semesters', semesters);

const sections = ['A', 'B', 'C'].map((name) => ({ _id: `section-${name}`, sectionName: name }));
await upsert('sections', sections);
const sectionByName = new Map(sections.map((s) => [s.sectionName, s]));

const majorDefs = [
  ['CS', 'Computer Science', 'FCS'],
  ['CT', 'Computer Technology', 'FCST'],
  ['CST', 'Computer Science and Technology', 'FIS'],
];
const majors = majorDefs.map(([majorCode, majorName, unitCode]) => ({
  _id: `major-${majorCode}`,
  majorCode,
  majorName,
  unitId: unitByCode(unitCode)._id,
}));
await upsert('majors', majors);
const majorByCode = new Map(majors.map((m) => [m.majorCode, m]));

const activeTerm = {
  _id: 'term-active',
  academicYear: 2026,
  startDate: '2025-09-01',
  endDate: '2026-08-31',
  status: 'ACTIVE',
};
await upsert('academicTerms', [activeTerm]);

// ---------------------------------------------------------------------------
// Positions
// ---------------------------------------------------------------------------
const POSITION_DEFS = [
  ['LECTURER', 'Lecturer'],
  ['HOD', 'Head of Department'],
  ['STUDENT_AFFAIRS_OFFICER', 'Student Affairs Officer'],
  ['FINANCE_OFFICER', 'Finance Officer'],
  ['ADMINISTRATIVE_OFFICER', 'Administrative Officer'],
  ['SENIOR_CLERK', 'Senior Clerk'],
  ['JUNIOR_CLERK', 'Junior Clerk'],
  ['RECTOR', 'Rector'],
  ['PRO_RECTOR', 'Pro-Rector'],
];
const positions = POSITION_DEFS.map(([positionName, description]) => ({
  _id: `position-${positionName}`,
  positionName,
  description,
}));
await upsert('positions', positions);
const positionByName = new Map(positions.map((p) => [p.positionName, p]));

// ---------------------------------------------------------------------------
// Users, staff, staff-position assignments
// ---------------------------------------------------------------------------
const ADMIN_EMAIL = 'nyiminyan0099@gmail.com';
const STAFF_DEFS = [
  // no, email, name, phone, unitCode, [[position, startDate], ...]
  ['STF000', ADMIN_EMAIL, 'System Admin', '09-0000000', 'FCS', [['LECTURER', '2024-01-01']]],
  ['STF001', 'dawmya@gmail.com', 'Daw Mya', '09-1111111', 'FCS', [['LECTURER', '2024-01-01'], ['HOD', '2024-01-01']]],
  ['STF002', 'dawaye@gmail.com', 'Daw Aye', '09-2222222', 'FCS', [['LECTURER', '2024-01-01']]],
  ['STF003', 'dawsandar@gmail.com', 'Daw Sandar', '09-3333333', 'FCS', [['LECTURER', '2024-01-01']]],
  ['STF013', 'dawmoe@gmail.com', 'Daw Moe', '09-4040404', 'FCST', [['LECTURER', '2024-01-01'], ['HOD', '2024-01-01']]],
  ['STF014', 'aungkyaw@gmail.com', 'U Aung Kyaw', '09-5050505', 'FCST', [['LECTURER', '2024-01-01']]],
  ['STF015', 'dawthida@gmail.com', 'Daw Thida', '09-6060606', 'FCST', [['LECTURER', '2024-01-01']]],
  ['STF016', 'htetnaing@gmail.com', 'U Htet Naing', '09-7070707', 'FIS', [['LECTURER', '2024-01-01'], ['HOD', '2024-01-01']]],
  ['STF017', 'dawsusu@gmail.com', 'Daw Su Su', '09-8080808', 'FIS', [['LECTURER', '2024-01-01']]],
  ['STF018', 'kyawmin@gmail.com', 'U Kyaw Min', '09-9090909', 'FIS', [['LECTURER', '2024-01-01']]],
  ['STF019', 'minzaw@gmail.com', 'U Min Zaw', '09-1112222', 'ITSM', [['LECTURER', '2024-01-01'], ['HOD', '2024-01-01']]],
  ['STF020', 'yeemon@gmail.com', 'Daw Yee Mon', '09-2223333', 'ITSM', [['LECTURER', '2024-01-01']]],
  ['STF021', 'soewin@gmail.com', 'U Soe Win', '09-3334444', 'ITSM', [['LECTURER', '2024-01-01']]],
  ['STF022', 'myintthein@gmail.com', 'U Myint Thein', '09-4445555', 'FC', [['LECTURER', '2024-01-01'], ['HOD', '2024-01-01']]],
  ['STF023', 'chawchaw@gmail.com', 'Daw Chaw Chaw', '09-5556666', 'FC', [['LECTURER', '2024-01-01']]],
  ['STF024', 'thura@gmail.com', 'U Thura', '09-6667777', 'FC', [['LECTURER', '2024-01-01']]],
  ['STF025', 'khinkhin@gmail.com', 'Daw Khin Khin', '09-7778888', 'DNL', [['LECTURER', '2024-01-01'], ['HOD', '2024-01-01']]],
  ['STF026', 'aungmin@gmail.com', 'U Aung Min', '09-8889999', 'DNL', [['LECTURER', '2024-01-01']]],
  ['STF027', 'hninwai@gmail.com', 'Daw Hnin Wai', '09-9990000', 'DNL', [['LECTURER', '2024-01-01']]],
  ['STF028', 'phyothura@gmail.com', 'U Phyo Thura', '09-1212121', 'DNS', [['LECTURER', '2024-01-01'], ['HOD', '2024-01-01']]],
  ['STF029', 'nilar@gmail.com', 'Daw Nilar', '09-3232323', 'DNS', [['LECTURER', '2024-01-01']]],
  ['STF004', 'kohtet@gmail.com', 'Ko Htet', '09-4444444', 'STUDENT_AFFAIRS', [['STUDENT_AFFAIRS_OFFICER', '2024-01-01'], ['SENIOR_CLERK', '2024-06-01']]],
  ['STF005', 'mama@gmail.com', 'Ma Ma', '09-5555555', 'STUDENT_AFFAIRS', [['STUDENT_AFFAIRS_OFFICER', '2024-01-01'], ['JUNIOR_CLERK', '2024-06-01']]],
  ['STF006', 'dawsu@gmail.com', 'Daw Su', '09-6666666', 'STUDENT_AFFAIRS', [['STUDENT_AFFAIRS_OFFICER', '2024-01-01'], ['HOD', '2024-01-01']]],
  ['STF007', 'komyo@gmail.com', 'Ko Myo', '09-7777777', 'FINANCE', [['FINANCE_OFFICER', '2024-01-01']]],
  ['STF008', 'dawyin@gmail.com', 'Daw Yin', '09-8888888', 'FINANCE', [['FINANCE_OFFICER', '2024-01-01'], ['SENIOR_CLERK', '2024-01-01']]],
  ['STF009', 'makhin@gmail.com', 'Ma Khin', '09-9999999', 'FINANCE', [['FINANCE_OFFICER', '2024-01-01'], ['HOD', '2024-01-01'], ['SENIOR_CLERK', '2024-06-01']]],
  ['STF010', 'dawnwe@gmail.com', 'Daw Nwe', '09-1010101', 'ADMIN', [['ADMINISTRATIVE_OFFICER', '2024-01-01'], ['HOD', '2024-01-01']]],
  ['STF011', 'dawphyu@gmail.com', 'Daw Phyu', '09-2020202', 'ADMIN', [['ADMINISTRATIVE_OFFICER', '2024-01-01'], ['JUNIOR_CLERK', '2024-06-01']]],
  ['STF012', 'komyo2@gmail.com', 'Ko Zaw', '09-3030303', 'ADMIN', [['ADMINISTRATIVE_OFFICER', '2024-01-01'], ['SENIOR_CLERK', '2024-01-01']]],
];

const DEMO_STUDENT_EMAIL = 'kyawthu100@gmail.com';

// Build every user, hashing staff/student/admin passwords once.
const staffHash = await bcrypt.hash('ucstgo@2026', 10);
const adminHash = await bcrypt.hash('@dmin123', 10);

const userDocs = [];
for (const [no, email, name, phone, unitCode, positionList] of STAFF_DEFS) {
  userDocs.push({
    _id: `user-${no}`,
    email,
    passwordHash: email === ADMIN_EMAIL ? adminHash : staffHash,
    roleName: email === ADMIN_EMAIL ? 'SYSTEM_ADMIN' : 'STAFF',
    isActive: true,
    failedLoginAttempts: 0,
    accountLockedUntil: null,
    registrationStatus: 'APPROVED',
    lastLogin: null,
    createdAt: now(),
    updatedAt: now(),
  });
}
userDocs.push({
  _id: 'user-student-demo',
  email: DEMO_STUDENT_EMAIL,
  passwordHash: staffHash,
  roleName: 'STUDENT',
  isActive: true,
  failedLoginAttempts: 0,
  accountLockedUntil: null,
  registrationStatus: 'APPROVED',
  lastLogin: null,
  createdAt: now(),
  updatedAt: now(),
});

// Generated student cohort (240) — mirrors DevDataInitializer's algorithm.
const NAME_POOL = [
  'Kyaw Kyaw', 'Aung Aung', 'Min Min', 'Ko Ko', 'Htet Htet', 'Mya Mya', 'Su Su', 'Thiri Win',
  'Aung Min', 'Kyaw Zin', 'Zaw Zaw', 'Nay Nay', 'Bo Bo', 'Thet Thet', 'Ei Ei', 'Hnin Hnin',
  'Khin Khin', 'May May', 'Yamin', 'Zin Zin', 'Phyu Phyu', 'Sandi', 'Wai Wai', 'Linn Linn',
  'Thant Zin', 'Hla Hla', 'Cho Cho', 'Nilar', 'Moe Moe', 'Aye Aye', 'Htet Aung', 'Kyaw Thu',
  'Zin Mar', 'Hnin Wai', 'Su Thiri', 'Aye Mya', 'Thandar', 'Khin Sandar', 'Nyein Nyein',
  'Zin Myo', 'Min Thu', 'Aung Ko', 'Kyaw Swar', 'Htet Lin', 'Wai Yan', 'Phyo Phyo', 'Thiha',
  'Kaung Kaung', 'Sithu', 'Myint Myint', 'Htet Naing', 'Aung Myo', 'Kyaw Min', 'Zar Ni',
  'Pyae Phyo', 'Naing Naing', 'Htun Htun', 'Thein Thein', 'San San', 'Aye Chan', 'Min Khant',
  'Ko Zaw', 'Aung Kyaw', 'Ye Ye', 'Kaung Myat', 'Thura', 'Zaw Min', 'Min Zaw', 'Htoo Htoo', 'Sai Sai',
];
const usedEmails = new Set(userDocs.map((u) => u.email));
const baseCounters = new Map();
const genStudents = [];
const SEMESTERS_TO_SEED = [2, 4, 6, 8];
const SECTION_NAMES = ['A', 'B', 'C'];
const MAJOR_CODES = ['CS', 'CT', 'CST'];
let total = 0;
let rollCounter = 1001;
for (const sem of SEMESTERS_TO_SEED) {
  for (let i = 0; i < 60; i++) {
    const secName = SECTION_NAMES[i % 3];
    const majorCode = MAJOR_CODES[Math.floor(i / 3) % 3];
    const name = NAME_POOL[total % NAME_POOL.length];
    const base = name.toLowerCase().replace(/[^a-z]/g, '');
    let counter = baseCounters.get(base) ?? 100;
    let email;
    do {
      email = `${base}${counter}@gmail.com`;
      counter++;
    } while (usedEmails.has(email));
    usedEmails.add(email);
    baseCounters.set(base, counter);
    const rollNo = `UCSTGO-${String(rollCounter++).padStart(4, '0')}`;

    userDocs.push({
      _id: `user-${rollNo}`,
      email,
      passwordHash: staffHash,
      roleName: 'STUDENT',
      isActive: true,
      failedLoginAttempts: 0,
      accountLockedUntil: null,
      registrationStatus: 'APPROVED',
      lastLogin: null,
      createdAt: now(),
      updatedAt: now(),
    });
    genStudents.push({ sem, secName, majorCode, name, email, rollNo, index: total });
    total++;
  }
}
await upsert('users', userDocs, 'email');

// Re-read users for canonical ids.
const userByEmail = new Map();
for (const u of await db.collection('users').find({}).toArray()) {
  userByEmail.set(u.email, u);
}

const staffDocs = [];
const spaDocs = [];
for (const [no, email, name, phone, unitCode, positionList] of STAFF_DEFS) {
  const user = userByEmail.get(email);
  const unit = unitByCode(unitCode);
  staffDocs.push({
    _id: `staff-${no}`,
    userId: user._id,
    staffNo: no,
    staffName: name,
    phoneNo: phone,
    batchYear: null,
    address: null,
    unitId: unit._id,
    unitName: unit.unitName,
    joinedAt: '2024-01-01',
    leftDate: null,
    positions: positionList.map(([p]) => p),
    createdAt: now(),
    updatedAt: now(),
  });
  for (const [positionName, startDate] of positionList) {
    spaDocs.push({
      _id: `spa-${no}-${positionName}-${startDate}`,
      staffId: `staff-${no}`,
      staffNo: no,
      positionId: positionByName.get(positionName)._id,
      positionName,
      startDate,
      endDate: null,
    });
  }
}
await upsert('staff', staffDocs, 'staffNo');
await upsert('staffPositionAssignments', spaDocs);

// Students
const studentDocs = [
  {
    _id: 'student-demo',
    userId: userByEmail.get(DEMO_STUDENT_EMAIL)._id,
    rollNo: 'UCSTGO-0001',
    studentName: 'Kyaw Thu',
    phoneNo: '09-0000000',
    address: null,
    batchYear: 2006,
    majorId: majorByCode.get('CS')._id,
    majorCode: 'CS',
    semesterId: 'semester-2',
    semesterNo: 2,
    sectionId: sectionByName.get('A')._id,
    sectionName: 'A',
    termId: activeTerm._id,
    gender: syntheticGender('Kyaw Thu', 'UCSTGO-0001'),
    createdAt: now(),
    updatedAt: now(),
  },
];
for (const s of genStudents) {
  studentDocs.push({
    _id: `student-${s.rollNo}`,
    userId: userByEmail.get(s.email)._id,
    rollNo: s.rollNo,
    studentName: s.name,
    phoneNo: `09-${String(s.index + 1).padStart(7, '0')}`,
    address: null,
    batchYear: 2000 + (8 - s.sem),
    majorId: majorByCode.get(s.majorCode)._id,
    majorCode: s.majorCode,
    semesterId: `semester-${s.sem}`,
    semesterNo: s.sem,
    sectionId: sectionByName.get(s.secName)._id,
    sectionName: s.secName,
    termId: activeTerm._id,
    gender: syntheticGender(s.name, s.rollNo),
    createdAt: now(),
    updatedAt: now(),
  });
}
await upsert('students', studentDocs, 'rollNo');

// ---------------------------------------------------------------------------
// Courses (curriculum)
// ---------------------------------------------------------------------------
const majorOfCode = (code) => {
  if (code.startsWith('CS-')) return 'CS';
  if (code.startsWith('CST-')) return 'CST';
  if (code.startsWith('CT-')) return 'CT';
  return 'CST';
};
const semesterOfCode = (code) => {
  const n = parseInt(code.match(/\d+/)[0], 10);
  return (Math.floor(n / 1000) - 1) * 2 + (Math.floor(n / 100) % 10);
};

const COURSE_BLOCKS = [
  ['FCS', [
    ['CST-1102', 'Principle of Information Technology', 1],
    ['CST-2112', 'Data Structures and Algorithms', 2],
    ['CST-2113', 'Programming Language in Java', 3],
    ['CST-3112', 'Professional Ethics', 4],
    ['CST-3113', 'Analysis of Algorithms', 5],
    ['CST-4112', 'Parallel and Distributed Computing', 6],
    ['CS-4115', 'Advanced Artificial Intelligence', 7],
    ['CST-4137', 'Emerging Technologies II', 8],
    ['CST-1212', 'Programming Logic & Design (Programming in C++)', 1],
    ['CST-2212', 'Artificial Intelligence', 2],
    ['CST-2213', 'Operating Systems', 3],
    ['CS-3212', 'Computer Vision', 4],
    ['CS-3215', 'Advanced Artificial Intelligence', 5],
    ['CST-3217', 'Emerging Technologies', 6],
  ]],
  ['FCST', [
    ['CST-2135', 'Computer Architecture & Organization', 1],
    ['CST-3136', 'Computer Networks', 2],
    ['CT-3134', 'Electronic Devices', 3],
    ['CT-3135', 'Control Systems', 4],
    ['CT-3137', 'Signals and Systems', 5],
    ['CT-4131', 'Cyber Security', 6],
    ['CT-4134', 'Embedded Systems Integrating to IoT', 7],
    ['CT-4125', 'Data Science', 8],
    ['CT-4136', 'Digital Forensics', 9],
    ['CT-4137', 'Embedded Robotics', 10],
    ['CST-1234', 'Digital and Logic Design', 1],
    ['CST-2235', 'Data Communication and Networking', 2],
    ['CT-2234', 'Digital System Design', 3],
    ['CT-2236', 'Circuits and Electronics', 4],
    ['CT-3231', 'Embedded and Microprocessor Systems', 5],
    ['CT-3232', 'Computer and Network Security', 6],
    ['CT-3233', 'Image Processing', 7],
    ['CT-3235', 'Digital Signal Processing', 8],
  ]],
  ['FIS', [
    ['CST-1123', 'Basic Data Processing', 1],
    ['CST-2123', 'Software Engineering', 2],
    ['CST-2126', 'Database Management System', 3],
    ['CS-3124', 'Software Quality Assurance and Testing', 4],
    ['CS-3125', 'Database System Structure', 5],
    ['CST-4123', 'Software Project Management', 6],
    ['CS-4124', 'Information Assurance and Security', 7],
    ['CS-4126', 'Data Science', 8],
    ['CST-1223', 'Database Fundamentals', 1],
    ['CST-2224', 'Software Analysis and Design', 2],
    ['CS-3223', 'Software Design and Development', 3],
    ['CST-3226', 'Data Mining', 4],
  ]],
  ['ITSM', [
    ['CST-1154', 'Web Development (HTML5+ CSS)', 1],
    ['CS-3117', 'Web Programming (J2EE)', 2],
    ['CS-3157A', 'Web Programming (PHP)', 3],
    ['CS-3157B', 'Web Programming (C#)', 4],
    ['CST-4158', 'Business Information System', 5],
    ['CS-2256', 'Web Technology (Java Script)', 1],
    ['CST-3254', 'Human Computer Interaction', 2],
    ['CST-3258', 'Business Information System', 3],
  ]],
  ['FC', [
    ['CST-1141', 'Calculus', 1],
    ['CST-2141', 'Linear Algebra', 2],
    ['CST-3141', 'Probability and Statistics', 3],
    ['CST-4141', 'Modeling and Simulation', 4],
    ['CST-1241', 'Discrete Mathematics', 1],
    ['CST-2241', 'Numerical Analysis and Differential Equations', 2],
    ['CS-3241', 'Operations Research', 3],
  ]],
  ['DNL', [
    ['M-1101', 'Myanmar Language', 1],
    ['E-1101', 'English Proficiency I', 2],
    ['E-2101', 'English Proficiency III', 3],
    ['E-4101', 'Business English', 4],
    ['M-1201', 'Myanmar Language', 1],
    ['E-1201', 'English Proficiency II', 2],
    ['E-2201', 'English Proficiency IV', 3],
  ]],
  ['DNS', [
    ['P-1101', 'College Physics', 1],
    ['P-1201', 'College Physics', 2],
  ]],
];

const courseDocs = [];
for (const [unitCode, list] of COURSE_BLOCKS) {
  for (const [courseCode, courseName, displayOrder] of list) {
    const mj = majorOfCode(courseCode);
    const semNo = semesterOfCode(courseCode);
    courseDocs.push({
      _id: `course-${courseCode}`,
      unitId: unitByCode(unitCode)._id,
      unitCode,
      courseCode,
      courseName,
      creditUnit: 3,
      majorId: majorByCode.get(mj)._id,
      majorCode: mj,
      semesterId: `semester-${semNo}`,
      semesterNo: semNo,
      isRequired: true,
      displayOrder,
      createdAt: now(),
      updatedAt: now(),
    });
  }
}
await upsert('courses', courseDocs, 'courseCode');

// ---------------------------------------------------------------------------
// Time slots (6 periods, 09:00–16:00)
// ---------------------------------------------------------------------------
const timeSlots = [
  { _id: 'slot-1', periodNo: 1, startTime: '09:00:00', endTime: '10:00:00', displayOrder: 1 },
  { _id: 'slot-2', periodNo: 2, startTime: '10:00:00', endTime: '11:00:00', displayOrder: 2 },
  { _id: 'slot-3', periodNo: 3, startTime: '11:00:00', endTime: '12:00:00', displayOrder: 3 },
  { _id: 'slot-4', periodNo: 4, startTime: '13:00:00', endTime: '14:00:00', displayOrder: 4 },
  { _id: 'slot-5', periodNo: 5, startTime: '14:00:00', endTime: '15:00:00', displayOrder: 5 },
  { _id: 'slot-6', periodNo: 6, startTime: '15:00:00', endTime: '16:00:00', displayOrder: 6 },
];
await upsert('timeSlots', timeSlots);

// ---------------------------------------------------------------------------
// Rooms — new collection (the old Spring Boot schema had no room concept).
// `roomType` CLASS = classroom (lectures), LAB = laboratory (lab sessions),
// THEATRE = large combined-class space.
//
// Capacity is uniform by room type: CLASS 60, LAB 50, THEATRE 120.
// This is the approved 37-room inventory (20 MAIN + 17 NEW). Floors are
// derived from the room number (1xx Ground, 2xx Second, 3xx Third) and are
// never stored.
// ---------------------------------------------------------------------------
const ROOM_BLOCKS = [
  // [building, roomType, numbers, capacity]
  ['MAIN', 'CLASS', [
    'M101', 'M102', 'M103', 'M104', 'M105',
    'M201', 'M202', 'M203', 'M204', 'M205', 'M206', 'M207', 'M208', 'M209',
    'M304', 'M307',
  ], 60],
  ['MAIN', 'LAB', ['M106', 'M107', 'M108', 'M109'], 50],
  ['NEW', 'CLASS', [
    'N101', 'N102', 'N103', 'N104', 'N105', 'N106',
    'N201', 'N202', 'N203',
    'N301', 'N302', 'N303', 'N304', 'N305', 'N306',
  ], 60],
  ['NEW', 'THEATRE', ['T101', 'T102'], 120],
];
const roomDocs = [];
for (const [building, roomType, numbers, capacity] of ROOM_BLOCKS) {
  for (const roomNumber of numbers) {
    roomDocs.push({
      _id: `room-${building}-${roomNumber}`,
      roomNumber,
      roomType,
      building,
      capacity,
      isActive: true,
      createdAt: now(),
      updatedAt: now(),
    });
  }
}
await upsert('rooms', roomDocs);

// The approved inventory is exhaustive: prune any room that is not part of it
// (e.g. the legacy ML201-ML204 / NL201-NL203 rows superseded by M2xx / N2xx).
{
  const keepIds = roomDocs.map((d) => d._id);
  const pruned = await db.collection('rooms').deleteMany({ _id: { $nin: keepIds } });
  if (pruned.deletedCount > 0) {
    console.log(`  rooms                       ${pruned.deletedCount} removed (not in the approved inventory)`);
  }
}

// ---------------------------------------------------------------------------
// Course meeting requirements — 2 sessions x 2 periods for every course
// ---------------------------------------------------------------------------
const cmrDocs = courseDocs.map((c) => ({
  _id: `cmr-${c.courseCode}-LECTURE`,
  courseId: c._id,
  courseCode: c.courseCode,
  meetingType: 'LECTURE',
  sessionsPerWeek: 2,
  periodsPerSession: 2,
}));
await upsert('courseMeetingRequirements', cmrDocs);

// ---------------------------------------------------------------------------
// Year-1 teaching assignments — rotated across STF001..003 x A/B/C
// ---------------------------------------------------------------------------
const year1 = courseDocs
  .filter((c) => c.semesterNo === 1 || c.semesterNo === 2)
  .sort((a, b) => a.courseCode.localeCompare(b.courseCode));
const staffByNo = new Map(staffDocs.map((s) => [s.staffNo, s]));
const taDocs = year1.map((c, idx) => {
  const staffNo = `STF00${(idx % 3) + 1}`;
  const secName = ['A', 'B', 'C'][idx % 3];
  return {
    _id: `ta-${c.courseCode}`,
    courseId: c._id,
    courseCode: c.courseCode,
    courseName: c.courseName,
    staffId: staffByNo.get(staffNo)._id,
    staffNo,
    sectionId: sectionByName.get(secName)._id,
    sectionName: secName,
    termId: activeTerm._id,
    assignmentStatus: 'PENDING',
    assignedAt: now(),
    assignedByStaffId: null,
  };
});
await upsert('teachingAssignments', taDocs);

// ---------------------------------------------------------------------------
// Exam types
// ---------------------------------------------------------------------------
await upsert('examTypes', [
  { _id: 'exam-type-final', examTypeName: 'Final' },
  { _id: 'exam-type-midterm', examTypeName: 'Midterm' },
  { _id: 'exam-type-quiz', examTypeName: 'Quiz' },
  { _id: 'exam-type-tutorial', examTypeName: 'Tutorial' },
]);

// ---------------------------------------------------------------------------
// Indexes
// ---------------------------------------------------------------------------
await db.collection('users').createIndex({ email: 1 }, { unique: true });
await db.collection('students').createIndex({ rollNo: 1 }, { unique: true });
await db.collection('staff').createIndex({ staffNo: 1 }, { unique: true });
await db.collection('courses').createIndex({ courseCode: 1 }, { unique: true });
await db.collection('organizationalUnits').createIndex({ unitCode: 1 }, { unique: true });
// Rooms — `(building, roomNumber)` is the real unique key (see docs/mongodb-schema.md §3).
await db.collection('rooms').createIndex({ building: 1, roomNumber: 1 }, { unique: true });
await db.collection('rooms').createIndex({ roomType: 1, building: 1, capacity: 1 });
await db.collection('rooms').createIndex({ isActive: 1 });
await db.collection('posts').createIndex({ status: 1, createdAt: -1 });
await db.collection('posts').createIndex({ authorEmail: 1 });
await db.collection('postLikes').createIndex({ postId: 1, userEmail: 1 }, { unique: true });
await db.collection('postComments').createIndex({ postId: 1, createdAt: 1 });
await db.collection('conversations').createIndex({ lastMessageAt: -1 });
await db.collection('chatMessages').createIndex({ conversationId: 1, createdAt: 1 });
await db.collection('notifications').createIndex({ recipientEmail: 1, createdAt: -1 });
await db.collection('activities').createIndex({ createdAt: -1 });
await db.collection('activityLikes').createIndex({ activityId: 1, userEmail: 1 }, { unique: true });
await db.collection('events').createIndex({ eventDate: -1 });
await db.collection('eventRegistrations').createIndex({ eventId: 1, userEmail: 1 }, { unique: true });
await db.collection('examResults').createIndex({ recipientEmail: 1, createdAt: -1 });
await db.collection('classSchedules').createIndex({ generationId: 1 });
await db.collection('classSchedules').createIndex({ termId: 1, dayOfWeek: 1 });
// Room double-booking checks + candidate lookup during generation.
await db.collection('classSchedules').createIndex({ roomId: 1, dayOfWeek: 1 });
await db.collection('classSchedules').createIndex({ teachingAssignmentId: 1 });
await db.collection('classSchedules').createIndex({ teachingGroupId: 1 });
await db.collection('classSessions').createIndex({ scheduleId: 1, sessionDate: 1 }, { unique: true });
await db.collection('attendance').createIndex({ sessionId: 1, studentId: 1 }, { unique: true });

console.log('\nSeed complete.');
await client.close();
