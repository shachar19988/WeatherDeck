import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { bindingFailure, explain, failures, suitsLimits, unchecked } from '../app/rules.ts';
import type { Conditions, Limits } from '../app/rules.ts';

// PlanRulesTest.java runs this same file, which is what keeps the notifications
// and the screen judging by one set of rules.
type Case = { name: string; limits: Limits; at: Conditions; fails: string[] };
const cases = JSON.parse(readFileSync(new URL('./rules-cases.json', import.meta.url), 'utf8')) as Case[];

for (const { name, limits, at, fails } of cases) {
  test(name, () => {
    assert.deepEqual(failures(at, limits).map(failure => failure.key), fails);
    assert.equal(suitsLimits(at, limits), fails.length === 0);
  });
}

const calm = cases[0].at;
const sup = cases[0].limits;

test('a day with one good hour has nothing binding', () => {
  assert.equal(bindingFailure([{ ...calm, wind: 20 }, calm], sup), null);
});
test('long winter nights do not hide the real reason', () => {
  const night = { ...calm, daylight: false };
  const windy = { ...calm, wind: 17 };
  const found = bindingFailure([...Array(14).fill(night), windy, { ...calm, wind: 21 }], sup);
  assert.deepEqual(found, { key: 'wind', value: 21 });
});
test('a day that is all dark says so', () => {
  assert.equal(bindingFailure([{ ...calm, daylight: false }], sup)?.key, 'dark');
});
test('too little wind reports the lowest reading', () => {
  assert.equal(bindingFailure([{ ...calm, wind: 5 }, { ...calm, wind: 2 }], { windMin: 6 })?.value, 2);
});
test('a rejected 10.3 is not printed as the limit it broke', () => {
  assert.equal(explain({ key: 'wind', value: 10.3 }, sup), 'wind 10.3 kt, limit 10');
  assert.equal(explain({ key: 'wind', value: 14.3 }, sup), 'wind 14 kt, limit 10');
});
test('unpublished gusts are owned up to', () => {
  assert.deepEqual(unchecked({ ...calm, gust: null }, { gustMax: 24 }), ['gusts']);
});
