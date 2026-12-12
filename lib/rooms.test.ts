// lib/rooms.test.ts
//
// Pure room-domain tests with synthetic fixtures. No database, no mutation.
// Run with:
//   node --experimental-transform-types lib/rooms.test.ts
//
// Covers the two pieces of domain support the approved 37-room inventory
// relies on:
//   • floor derivation from the room number (1xx/2xx/3xx)
//   • the uniform capacity policy (CLASS 60, LAB 50, THEATRE 120)

import {
  ROOM_TYPES,
  ROOM_TYPE_LABEL,
  ROOM_CAPACITY_BY_TYPE,
  capacityForType,
  FLOORS,
  FLOOR_LABEL,
  floorFromRoomNumber,
  isRoomType,
  parseRoomInput,
} from './rooms.ts';

let passes = 0;
let failures = 0;

function assert(cond: boolean, msg: string): void {
  if (cond) passes++;
  else {
    failures++;
    console.error(`FAIL: ${msg}`);
  }
}

function assertEqual(actual: unknown, expected: unknown, msg: string): void {
  assert(
    JSON.stringify(actual) === JSON.stringify(expected),
    `${msg} (actual=${JSON.stringify(actual)}, expected=${JSON.stringify(expected)})`,
  );
}

// ---------------------------------------------------------------------------
// Room types
// ---------------------------------------------------------------------------
function roomTypes(): void {
  assertEqual(ROOM_TYPES, ['CLASS', 'LAB', 'THEATRE'], 'ROOM_TYPES lists CLASS, LAB, THEATRE');
  assertEqual(ROOM_TYPE_LABEL.THEATRE, 'Theatre', 'THEATRE has a label');
  assertEqual(ROOM_TYPE_LABEL.CLASS, 'Classroom', 'CLASS has a label');
  assertEqual(ROOM_TYPE_LABEL.LAB, 'Laboratory', 'LAB has a label');
  for (const t of ROOM_TYPES) {
    assert(isRoomType(t), `isRoomType accepts ${t}`);
    assertEqual(typeof ROOM_TYPE_LABEL[t], 'string', `${t} has a string label`);
  }
  assert(!isRoomType('THEATERS'), 'isRoomType rejects an unknown type');
  assert(!isRoomType('class'), 'isRoomType is case sensitive');
  assert(!isRoomType(42), 'isRoomType rejects a non-string');
}

// ---------------------------------------------------------------------------
// Capacity policy — uniform by room type
// ---------------------------------------------------------------------------
function capacityPolicy(): void {
  assertEqual(ROOM_CAPACITY_BY_TYPE.CLASS, 60, 'CLASS seats 60');
  assertEqual(ROOM_CAPACITY_BY_TYPE.LAB, 50, 'LAB seats 50');
  assertEqual(ROOM_CAPACITY_BY_TYPE.THEATRE, 120, 'THEATRE seats 120');

  assertEqual(capacityForType('CLASS'), 60, 'capacityForType(CLASS) = 60');
  assertEqual(capacityForType('LAB'), 50, 'capacityForType(LAB) = 50');
  assertEqual(capacityForType('THEATRE'), 120, 'capacityForType(THEATRE) = 120');

  for (const t of ROOM_TYPES) {
    assertEqual(capacityForType(t), ROOM_CAPACITY_BY_TYPE[t], `${t} capacity is a pure function of the type`);
  }

  // The laboratory maximum is 50 — enforced by the uniform policy.
  assert(capacityForType('LAB') <= 50, 'LAB capacity never exceeds 50');
  assert(capacityForType('THEATRE') > capacityForType('CLASS'), 'THEATRE is larger than CLASS');
}

// ---------------------------------------------------------------------------
// Floor derivation
// ---------------------------------------------------------------------------
function floorDerivation(): void {
  assertEqual(FLOORS, ['GROUND', 'SECOND', 'THIRD'], 'FLOORS lists Ground, Second, Third');
  assertEqual(FLOOR_LABEL.GROUND, 'Ground floor', '1xx is the Ground floor (not "First floor")');
  assertEqual(FLOOR_LABEL.SECOND, 'Second floor', '2xx is the Second floor');
  assertEqual(FLOOR_LABEL.THIRD, 'Third floor', '3xx is the Third floor');

  const cases: Array<[string, string | null]> = [
    ['M101', 'GROUND'],
    ['M105', 'GROUND'],
    ['M106', 'GROUND'],
    ['M109', 'GROUND'],
    ['M201', 'SECOND'],
    ['M204', 'SECOND'],
    ['M209', 'SECOND'],
    ['N101', 'GROUND'],
    ['N106', 'GROUND'],
    ['N201', 'SECOND'],
    ['N203', 'SECOND'],
    ['N301', 'THIRD'],
    ['N306', 'THIRD'],
    ['M304', 'THIRD'],
    ['M307', 'THIRD'],
    ['T101', 'GROUND'],
    ['T102', 'GROUND'],
    // Theatres use numeric codes, so they resolve to the Ground floor.
    ['M101A', 'GROUND'],
    ['N203B', 'SECOND'],
    // Only 1xx-3xx carry a floor; the first digit decides, whatever follows.
    ['M110', 'GROUND'],
    ['M401', null],
    ['X', null],
    ['', null],
  ];
  for (const [roomNumber, expected] of cases) {
    assertEqual(floorFromRoomNumber(roomNumber), expected, `floorFromRoomNumber(${roomNumber})`);
  }

  // Every room in the approved 37-room inventory derives a floor.
  const inventory = [
    'M101', 'M102', 'M103', 'M104', 'M105',
    'M106', 'M107', 'M108', 'M109',
    'M201', 'M202', 'M203', 'M204', 'M205', 'M206', 'M207', 'M208', 'M209',
    'M304', 'M307',
    'N101', 'N102', 'N103', 'N104', 'N105', 'N106',
    'N201', 'N202', 'N203',
    'N301', 'N302', 'N303', 'N304', 'N305', 'N306',
    'T101', 'T102',
  ];
  assertEqual(inventory.length, 37, 'the approved inventory has 37 rooms');
  assert(inventory.every((r) => floorFromRoomNumber(r) !== null), 'every approved room derives a floor');

  const byFloor: Record<string, number> = {};
  for (const r of inventory) {
    const f = floorFromRoomNumber(r) as string;
    byFloor[f] = (byFloor[f] ?? 0) + 1;
  }
  assertEqual(byFloor.GROUND, 17, '17 Ground-floor rooms');
  assertEqual(byFloor.SECOND, 12, '12 Second-floor rooms');
  assertEqual(byFloor.THIRD, 8, '8 Third-floor rooms');
}

// ---------------------------------------------------------------------------
// Input validation accepts the new type
// ---------------------------------------------------------------------------
function validation(): void {
  const ok = parseRoomInput({ roomNumber: 'T101', roomType: 'THEATRE', building: 'NEW', capacity: 120 });
  assert(ok.ok, 'parseRoomInput accepts a theatre room');
  if (ok.ok) {
    assertEqual(ok.value.roomType, 'THEATRE', 'the parsed type is THEATRE');
    assertEqual(ok.value.capacity, 120, 'the parsed capacity is 120');
  }

  const bad = parseRoomInput({ roomType: 'HALL' });
  assert(!bad.ok, 'parseRoomInput rejects an unknown room type');

  const badCapacity = parseRoomInput({ capacity: 0 });
  assert(!badCapacity.ok, 'parseRoomInput rejects a non-positive capacity');
}

function main(): void {
  roomTypes();
  capacityPolicy();
  floorDerivation();
  validation();

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exitCode = failures === 0 ? 0 : 1;
}

void main();
