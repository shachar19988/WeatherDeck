import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { isOffshore } from '../app/shore.ts';

type Case = { name: string; water: boolean[] | null; windFrom: number | null; offshore: boolean };
const cases = JSON.parse(readFileSync(new URL('./shore-cases.json', import.meta.url), 'utf8')) as Case[];
for (const { name, water, windFrom, offshore } of cases) {
  test(name, () => assert.equal(isOffshore(water && { sectors: water, water: true }, windFrom), offshore));
}
