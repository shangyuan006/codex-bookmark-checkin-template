import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

test('unit and contract suites cover every test file once, including mixed browser files', async () => {
  const expected = (await fs.readdir('tests')).filter(name => name.endsWith('.test.mjs')).map(name => 'tests/' + name).sort();
  const suites = await Promise.all(['unit', 'contracts'].map(async suite => {
    const { stdout } = await promisify(execFile)(process.execPath, ['scripts/run-test-suite.mjs', suite, '--list'], { windowsHide: true });
    return JSON.parse(stdout).files;
  }));
  const files = suites.flat().sort();
  assert.deepEqual(files, expected);
  assert.equal(new Set(files).size, files.length);
  assert.ok(suites[0].includes('tests/dec12-piggo-verification.test.mjs'));
});
