import test from 'node:test';
import assert from 'node:assert/strict';
import { validateRuntimeConfig } from '../src/runtime-config.mjs';
import { getSamePageManualRule } from '../src/same-page-checkin.mjs';

const origin = 'https://private.example';
const samePage = { expectedPath: '/calendar', widgetSelector: '.challenge', responseSelector: 'input.response', actionName: 'Check in' };
const login = { enabled: true, kind: 'password_form', loginPath: '/login', returnPath: '/calendar',
  sessionPath: '/me', formSelector: 'form', usernameSelector: 'input.user', passwordSelector: 'input.password',
  submitText: 'Login', challengeSelector: '.challenge', waitMs: 15000 };
const unlock = { enabled: true, kind: 'password_srp', lockedPath: '/locked', returnPath: '/calendar',
  successPath: '/unlock', sessionPath: '/me', formSelector: 'form', headingSelector: 'h1', headingText: 'Unlock',
  usernameSelector: 'input.user', passwordSelector: 'input.password', submitText: 'Unlock', waitMs: 15000 };
const config = {
  piggoCalendarRules: { [origin]: { enabled: true, timeoutMs: 30000 } },
  samePageManualCheckinRules: { [origin]: samePage },
  retainedLoginRules: { [origin]: login }, idleUnlockRules: { [origin]: unlock },
  sequentialActionRules: { [origin]: { steps: [{ url: origin + '/calendar', actionType: 'daily_checkin',
    actionTexts: ['Check in'], waitMs: 10000, responseEvidence: [{ urlIncludes: '/checkin', methods: ['POST'],
      statuses: [200], successAny: [{ path: 'ok', equals: true }] }] }] } },
  savedLoginSessionRules: { [origin]: { type: 'bearer_refresh', selfPath: '/me', refreshPath: '/refresh',
    challengeRecovery: { provider: 'aliyun_esa', path: '/me', timeoutMs: 12000 } } },
};

test('complete private rules use the same validation before runtime', () => {
  assert.deepEqual(validateRuntimeConfig(config, { strictUnknown: true }), { ok: true, issues: [] });
});

test('direct same-page parsing never exposes a malformed private expression', () => {
  assert.throws(() => getSamePageManualRule({ origin }, { samePageManualCheckinRules: {
    [origin]: { ...samePage, actionTextPattern: '^PRIVATE[$' },
  } }), { message: 'Invalid same-page action text pattern' });
});

const invalid = [
  ['piggoCalendarRules', { enabled: true, timeoutMs: 'PRIVATE' }],
  ['piggoCalendarRules', { enabled: true, timeoutMs: 30001 }],
  ['piggoCalendarRules', { enabled: true, expectedAccountFingerprint: 'PRIVATE' }],
  ['retainedLoginRules', { ...login, kind: 'typo' }],
  ['retainedLoginRules', { ...login, returnPath: '/elsewhere' }],
  ['retainedLoginRules', { ...login, sessionPath: '//other.example/me' }],
  ['retainedLoginRules', { ...login, waitMs: '15000' }],
  ['idleUnlockRules', { ...unlock, returnPath: '/elsewhere' }],
  ['idleUnlockRules', { ...unlock, formSelector: '' }],
  ['samePageManualCheckinRules', { ...samePage, verificationProvider: 'typo' }],
  ['samePageManualCheckinRules', { ...samePage, actionTextPattern: '[' }],
  ['samePageManualCheckinRules', { ...samePage, verificationTimoutMs: 1000 }],
  ['samePageManualCheckinRules', { ...samePage, sequentialActionType: 'different' }],
  ['savedLoginSessionRules', { type: 'bearer_refresh' }],
  ['savedLoginSessionRules', { type: 'new_api', userStorageKeys: [] }],
  ['savedLoginSessionRules', { ...config.savedLoginSessionRules[origin], challengeRecovery: { provider: 'aliyun_esa', path: '/me', timeoutMs: 15001 } }],
  ['savedLoginSessionRules', { ...config.savedLoginSessionRules[origin], challengeRecovery: { provider: 'aliyun_esa', path: '//other.example/me' } }],
  ['sequentialActionRules', { steps: [] }],
  ['sequentialActionRules', { steps: [{ url: origin + '/calendar', actionTexts: ['Check in'], waitMs: 'PRIVATE' }] }],
  ['sequentialActionRules', { steps: [{ url: origin + '/calendar', actionTexts: ['Check in'], statusCheck: { url: origin + '/me', readOnly: false, signedField: 'done' } }] }],
  ['sequentialActionRules', { steps: [{ url: origin + '/calendar', actionTexts: ['Check in'], responseEvidence: [{ urlIncludes: '/checkin', successAny: [] }] }] }],
  ['siteCycleRules', { timeZone: 'Invalid/Timezone' }],
  ['siteCycleRules', { resetAt: '25:00' }],
];
invalid.forEach(([name, entry], index) => test(`deep rule validation rejects invalid rule ${index + 1}`, () => {
  const result = validateRuntimeConfig({ ...config, [name]: { [origin]: entry } });
  assert.equal(result.ok, false);
  assert.ok(result.issues.some(issue => issue.field.startsWith(name + '.[origin]')));
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|private\.example|other\.example|elsewhere/);
}));

test('partial overrides validate types but defer required fields and cross-rule references until merging', () => {
  const overrides = { retainedLoginRules: { [origin]: { waitMs: 12000 } },
    savedLoginSessionRules: { [origin]: { challengeRecovery: { timeoutMs: 10000 } } } };
  assert.equal(validateRuntimeConfig(overrides, { strictUnknown: true, partial: true }).ok, true);
  assert.equal(validateRuntimeConfig(overrides).ok, false);
  assert.equal(validateRuntimeConfig({ retainedLoginRules: { [origin]: { waitMs: 'PRIVATE' } } }, { partial: true }).ok, false);
  const merged = structuredClone(config);
  Object.assign(merged.retainedLoginRules[origin], overrides.retainedLoginRules[origin]);
  Object.assign(merged.savedLoginSessionRules[origin].challengeRecovery, overrides.savedLoginSessionRules[origin].challengeRecovery);
  assert.equal(validateRuntimeConfig(merged, { strictUnknown: true }).ok, true);
});

test('disabled opt-in rules remain valid without enabled-only fields', () => {
  for (const name of ['piggoCalendarRules', 'retainedLoginRules', 'idleUnlockRules', 'samePageManualCheckinRules', 'unsignedSubmissionRecoveryRules']) {
    assert.equal(validateRuntimeConfig({ [name]: { [origin]: { enabled: false } } }).ok, true, name);
  }
});

test('same-page sequence matching accepts the exact configured action', () => {
  const matching = structuredClone(config);
  matching.samePageManualCheckinRules[origin].sequentialActionType = 'daily_checkin';
  assert.equal(validateRuntimeConfig(matching).ok, true);
  matching.sequentialActionRules[origin].steps[0].url = origin + '/other';
  assert.equal(validateRuntimeConfig(matching).ok, false);
});
