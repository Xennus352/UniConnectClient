// lib/section-rooms.test.ts
//
// Pure section-home-room mapping tests — no database required.
// Run with: node --experimental-transform-types --test lib/section-rooms.test.ts

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDefaultSectionRoomMapping,
  buildingForSemesterNo,
  naturalRoomCompare,
  orderSectionRoomPairs,
  parseSectionRoomUpdate,
  resolveSectionRoomAssignments,
  sectionNameFromId,
  sectionOrder,
  sectionRoomId,
  sectionRoomKey,
  sectionRoomToRecord,
  semesterNoFromId,
  type SectionRoomPair,
  type SectionRoomRoom,
  type SectionRoomRow,
} from './section-rooms.ts';

const room = (
  roomNumber: string,
  building: 'MAIN' | 'NEW',
  roomType: 'CLASS' | 'LAB' | 'THEATRE' = 'CLASS',
  isActive = true,
): SectionRoomRoom => ({
  _id: `room-${building}-${roomNumber}`,
  roomNumber,
  roomType,
  building,
  capacity: roomType === 'THEATRE' ? 120 : roomType === 'LAB' ? 50 : 60,
  isActive,
});

const pair = (semesterNo: number, sectionName: string): SectionRoomPair => ({
  semesterId: `semester-${semesterNo}`,
  semesterNo,
  sectionId: `section-${sectionName}`,
  sectionName,
});

test('id helpers derive section names and semester numbers', () => {
  assert.equal(sectionNameFromId('section-CT'), 'CT');
  assert.equal(sectionNameFromId('section-A'), 'A');
  assert.equal(sectionNameFromId('A'), 'A');
  assert.equal(semesterNoFromId('semester-8'), 8);
  assert.equal(semesterNoFromId('semester-12'), 12);
  assert.equal(semesterNoFromId('term-active'), null);
  assert.equal(sectionRoomKey('semester-8', 'section-A'), 'semester-8|section-A');
  assert.equal(sectionRoomId('semester-8', 'section-A'), 'section-room-semester-8-section-A');
});

test('building policy: semesters 1–4 NEW, 5–8 MAIN', () => {
  assert.equal(buildingForSemesterNo(1), 'NEW');
  assert.equal(buildingForSemesterNo(4), 'NEW');
  assert.equal(buildingForSemesterNo(5), 'MAIN');
  assert.equal(buildingForSemesterNo(8), 'MAIN');
});

test('section ordering is A, B, C, CT, then unknown names', () => {
  assert.ok(sectionOrder('A') < sectionOrder('B'));
  assert.ok(sectionOrder('B') < sectionOrder('C'));
  assert.ok(sectionOrder('C') < sectionOrder('CT'));
  assert.ok(sectionOrder('CT') < sectionOrder('D'));
});

test('room numbers sort naturally (N101 before N201)', () => {
  assert.ok(naturalRoomCompare('N101', 'N201') < 0);
  assert.ok(naturalRoomCompare('M101', 'M102') < 0);
  assert.ok(naturalRoomCompare('M102', 'M201') < 0);
});

test('default mapping uses each building’s classrooms in natural order', () => {
  const rooms = [
    room('M102', 'MAIN'),
    room('N201', 'NEW'),
    room('M101', 'MAIN'),
    room('N102', 'NEW'),
    room('N101', 'NEW'),
    room('M203', 'MAIN'),
    room('N103', 'NEW'),
    room('N104', 'NEW'),
  ];
  const pairs = [pair(5, 'C'), pair(1, 'C'), pair(1, 'A'), pair(5, 'A'), pair(1, 'B'), pair(5, 'B')];
  const mapping = buildDefaultSectionRoomMapping(rooms, pairs);

  assert.equal(mapping.get('semester-1|section-A')?.roomNumber, 'N101');
  assert.equal(mapping.get('semester-1|section-B')?.roomNumber, 'N102');
  assert.equal(mapping.get('semester-1|section-C')?.roomNumber, 'N103');
  assert.equal(mapping.get('semester-5|section-A')?.roomNumber, 'M101');
  assert.equal(mapping.get('semester-5|section-B')?.roomNumber, 'M102');
  assert.equal(mapping.get('semester-5|section-C')?.roomNumber, 'M203');
});

test('default mapping is stable regardless of input order', () => {
  const rooms = [room('N101', 'NEW'), room('N102', 'NEW'), room('M101', 'MAIN')];
  const pairs = [pair(1, 'B'), pair(1, 'A'), pair(5, 'A')];
  const forward = buildDefaultSectionRoomMapping(rooms, pairs);
  const reversed = buildDefaultSectionRoomMapping([...rooms].reverse(), [...pairs].reverse());
  assert.deepEqual([...forward.entries()], [...reversed.entries()]);
});

test('default mapping de-duplicates repeated (semester, section) pairs', () => {
  const rooms = [room('N101', 'NEW'), room('N102', 'NEW')];
  const pairs = [pair(1, 'A'), pair(1, 'A'), pair(1, 'A'), pair(1, 'B')];
  const mapping = buildDefaultSectionRoomMapping(rooms, pairs);
  assert.equal(mapping.size, 2);
  assert.equal(mapping.get('semester-1|section-A')?.roomNumber, 'N101');
  assert.equal(mapping.get('semester-1|section-B')?.roomNumber, 'N102');
});

test('default mapping ignores labs, theatres and inactive classrooms', () => {
  const rooms = [
    room('M106', 'MAIN', 'LAB'),
    room('T101', 'NEW', 'THEATRE'),
    room('N101', 'NEW', 'CLASS', false),
    room('N102', 'NEW'),
  ];
  const mapping = buildDefaultSectionRoomMapping(rooms, [pair(1, 'A'), pair(1, 'B')]);
  assert.equal(mapping.size, 1);
  assert.equal(mapping.get('semester-1|section-A')?.roomNumber, 'N102');
  assert.equal(mapping.has('semester-1|section-B'), false);
});

test('default mapping never reuses a room and reports exhaustion by omission', () => {
  const rooms = [room('N101', 'NEW'), room('N102', 'NEW'), room('M101', 'MAIN')];
  const mapping = buildDefaultSectionRoomMapping(rooms, [pair(1, 'A'), pair(1, 'B'), pair(1, 'C')]);
  assert.equal(mapping.size, 2);
  assert.equal(mapping.has('semester-1|section-C'), false);
  // MAIN rooms are not borrowed for a NEW-building semester.
  assert.equal(mapping.get('semester-1|section-A')?.building, 'NEW');
});

test('sectionRoomToRecord prefers the live room values', () => {
  const row: SectionRoomRow = {
    _id: 'section-room-semester-8-section-A',
    semesterId: 'semester-8',
    semesterNo: 8,
    sectionId: 'section-A',
    sectionName: 'A',
    roomId: 'room-MAIN-M208',
    roomNumber: 'OLD',
    building: 'NEW',
    capacity: 10,
  };
  const record = sectionRoomToRecord(row, {
    _id: 'room-MAIN-M208',
    roomNumber: 'M208',
    roomType: 'CLASS',
    building: 'MAIN',
    capacity: 60,
  });
  assert.deepEqual(record, {
    semesterId: 'semester-8',
    semesterNo: 8,
    sectionId: 'section-A',
    sectionName: 'A',
    roomId: 'room-MAIN-M208',
    roomNumber: 'M208',
    building: 'MAIN',
    capacity: 60,
    source: 'CONFIGURED',
  });
});

test('resolve prefers explicit configuration and keeps defaults off reserved rooms', () => {
  const rooms = [
    room('N101', 'NEW'),
    room('N102', 'NEW'),
    room('N103', 'NEW'),
  ];
  const pairs = [pair(1, 'A'), pair(1, 'B'), pair(1, 'C')];
  const configured = new Map([['semester-1|section-B', 'room-NEW-N103']]);
  const resolved = resolveSectionRoomAssignments(rooms, pairs, configured);

  assert.deepEqual(
    resolved.map((item) => [item.pair.sectionName, item.room?.roomNumber ?? null, item.source]),
    [
      ['A', 'N101', 'DEFAULT'],
      ['B', 'N103', 'CONFIGURED'],
      ['C', 'N102', 'DEFAULT'],
    ],
  );
});

test('resolve marks a pair MISSING when every classroom is exhausted', () => {
  const rooms = [room('N101', 'NEW')];
  const pairs = [pair(1, 'A'), pair(1, 'B')];
  const resolved = resolveSectionRoomAssignments(rooms, pairs, new Map());
  assert.equal(resolved[0].source, 'DEFAULT');
  assert.equal(resolved[1].source, 'MISSING');
  assert.equal(resolved[1].room, null);
});

test('resolve marks a configured but deleted room MISSING and never fills it with a default', () => {
  const rooms = [room('N101', 'NEW'), room('N102', 'NEW')];
  const pairs = [pair(1, 'A'), pair(1, 'B')];
  const configured = new Map([['semester-1|section-A', 'room-NEW-GONE']]);
  const resolved = resolveSectionRoomAssignments(rooms, pairs, configured);
  const sem1A = resolved.find((item) => item.pair.sectionName === 'A')!;
  const sem1B = resolved.find((item) => item.pair.sectionName === 'B')!;
  assert.equal(sem1A.source, 'MISSING');
  assert.equal(sem1A.room, null);
  // The deleted override still reserves nothing, so B gets the first free room.
  assert.equal(sem1B.source, 'DEFAULT');
  assert.equal(sem1B.room?.roomNumber, 'N101');
});

test('orderSectionRoomPairs de-duplicates and sorts by semester then section', () => {
  const ordered = orderSectionRoomPairs([
    pair(5, 'CT'), pair(1, 'C'), pair(5, 'A'), pair(1, 'A'), pair(1, 'A'),
  ]);
  assert.deepEqual(
    ordered.map((item) => `${item.semesterNo}${item.sectionName}`),
    ['1A', '1C', '5A', '5CT'],
  );
});

test('parseSectionRoomUpdate requires semesterId, sectionId and roomId', () => {
  assert.equal(parseSectionRoomUpdate(null).ok, false);
  assert.equal(parseSectionRoomUpdate({}).ok, false);
  assert.equal(parseSectionRoomUpdate({ semesterId: 'semester-8', sectionId: 'section-A' }).ok, false);
  assert.equal(parseSectionRoomUpdate({ semesterId: 'semester-8', roomId: 'room-MAIN-M208' }).ok, false);
  assert.equal(parseSectionRoomUpdate({ sectionId: 'section-A', roomId: 'room-MAIN-M208' }).ok, false);

  const parsed = parseSectionRoomUpdate({
    semesterId: ' semester-8 ',
    sectionId: ' section-A ',
    roomId: ' room-MAIN-M208 ',
  });
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.ok ? parsed.value : null, {
    semesterId: 'semester-8',
    sectionId: 'section-A',
    roomId: 'room-MAIN-M208',
  });
});
