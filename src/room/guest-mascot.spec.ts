import { guestMascot } from './guest-mascot';

it('keeps 64 distinct guest identities stable as students join', () => {
  const students = Array.from({ length: 64 }, (_, n) => 'i' + (100 + n));
  const all = students.map(id => guestMascot({ id: 'lesson', students }, id)!);
  expect(new Set(all.map(item => item.name)).size).toBe(64);
  expect(new Set(all.map(item => item.color)).size).toBe(64);
  expect(guestMascot({ id: 'lesson', students: ['i100', '203', 'i101'] }, 'i101')).toEqual(all[1]);
  expect(guestMascot({ id: 'lesson', students: ['203'] }, '203')).toBeUndefined();
});
