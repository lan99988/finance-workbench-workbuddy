import test from 'node:test';
import assert from 'node:assert/strict';
import {shanghaiToday} from '../src/calendar.mjs';
test('Shanghai month switches at UTC 16:00, not UTC midnight',()=>{
 assert.equal(shanghaiToday(new Date('2026-11-30T15:59:59.999Z')),'2026-11-30');
 assert.equal(shanghaiToday(new Date('2026-11-30T16:00:00.000Z')),'2026-12-01');
 assert.equal(shanghaiToday(new Date('2026-11-30T23:59:59.999Z')),'2026-12-01');
});
test('Shanghai calendar handles leap day and year boundary',()=>{
 assert.equal(shanghaiToday(new Date('2028-02-28T16:00:00Z')),'2028-02-29');
 assert.equal(shanghaiToday(new Date('2026-12-31T15:59:59Z')),'2026-12-31');
 assert.equal(shanghaiToday(new Date('2026-12-31T16:00:00Z')),'2027-01-01');
 assert.throws(()=>shanghaiToday(new Date(NaN)),RangeError);
});
