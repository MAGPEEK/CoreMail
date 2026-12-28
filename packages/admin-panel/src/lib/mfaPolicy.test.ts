import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  adminPromptVisible, adminsWithoutMfa, changedFields, dayKey, daysLeft, factorMissing,
  formProblem, overrideLeavesAdminWithoutMfa, rememberChoice, requiredFor, resolveLevel, weakensPolicy,
  type AdminAccount, type MfaPolicyForm,
} from './mfaPolicy.ts';

const FORM: MfaPolicyForm = {
  users: 'optional', admins: 'as_users', graceDays: 7, blocksPrimaryPassword: false,
  adminGraceDays: 14, rememberDays: 30, rememberDaysAdmins: 30,
};

test('resolveLevel: override > admin rule > all users', () => {
  const f = { users: 'optional' as const, admins: 'required' as const };
  assert.deepEqual(resolveLevel(f, { role: 'HELP_DESK', mfaPolicy: null }), { level: 'required', source: 'admin' });
  assert.deepEqual(resolveLevel(f, { role: 'USER', mfaPolicy: null }), { level: 'optional', source: 'global' });
  assert.deepEqual(resolveLevel(f, { role: 'HELP_DESK', mfaPolicy: 'off' }), { level: 'off', source: 'user' });
  assert.deepEqual(resolveLevel({ users: 'required', admins: 'as_users' }, { role: 'HELP_DESK', mfaPolicy: null }),
    { level: 'required', source: 'global' });
});

test('adminsWithoutMfa: only admins without a requirement AND without a factor', () => {
  const admins: AdminAccount[] = [
    { id: 'a', email: 'a@x', role: 'ORGANIZATION_MANAGEMENT', mfaPolicy: null, enrolled: false },
    { id: 'b', email: 'b@x', role: 'HELP_DESK', mfaPolicy: null, enrolled: true },
    { id: 'c', email: 'c@x', role: 'HELP_DESK', mfaPolicy: 'required', enrolled: false },
  ];
  assert.deepEqual(adminsWithoutMfa({ users: 'optional', admins: 'as_users' }, admins).map((a) => a.id), ['a']);
  assert.deepEqual(adminsWithoutMfa({ users: 'optional', admins: 'required' }, admins), []);
});

test('remember choices and form checks', () => {
  assert.equal(rememberChoice(0), '0');
  assert.equal(rememberChoice(30), '30');
  assert.equal(rememberChoice(45), 'custom');
  assert.equal(formProblem(FORM), null);
  assert.equal(formProblem({ ...FORM, adminGraceDays: 15 }), 'admin_grace');
  assert.equal(formProblem({ ...FORM, rememberDays: 30, rememberDaysAdmins: 60 }), 'remember_admins');
  assert.deepEqual(changedFields(FORM, { ...FORM, users: 'off' }), { users: 'off' });
});

test('weakensPolicy: any single weaker setting counts, stricter or equal ones do not', () => {
  const strict: MfaPolicyForm = { ...FORM, users: 'required', admins: 'required', blocksPrimaryPassword: true };
  const weaker: Partial<MfaPolicyForm>[] = [
    { users: 'optional' }, { users: 'off' }, { admins: 'as_users' }, { blocksPrimaryPassword: false },
    { graceDays: 8 }, { adminGraceDays: 15 }, { rememberDays: 31 }, { rememberDaysAdmins: 31 },
    { users: 'off', graceDays: 0 },
  ];
  for (const w of weaker) assert.equal(weakensPolicy(strict, { ...strict, ...w }), true, JSON.stringify(w));
  assert.equal(weakensPolicy(strict, strict), false);
  const usersOnly: MfaPolicyForm = { ...FORM, users: 'required' };
  assert.equal(weakensPolicy(usersOnly, { ...usersOnly, admins: 'required' }), true, 'admins get a new grace period');
  assert.equal(weakensPolicy(usersOnly, { ...usersOnly, admins: 'required', adminGraceDays: 0 }), false);
  assert.equal(weakensPolicy(FORM, { ...strict, graceDays: 0, adminGraceDays: 0, rememberDays: 0, rememberDaysAdmins: 0 }), false);
});

test('factorMissing: only a known session without a second factor', () => {
  assert.equal(factorMissing({ role: 'ORGANIZATION_MANAGEMENT', mfaVerified: false }), true);
  assert.equal(factorMissing({ role: 'ORGANIZATION_MANAGEMENT', mfaVerified: true }), false);
  assert.equal(factorMissing({ role: null, mfaVerified: false }), false, 'permissions unknown');
});

test('requiredFor: exceptions keep the grace period reachable', () => {
  const c = { total: 5, enrolled: 1, requiredByException: 0 };
  assert.equal(requiredFor(true, c), 'all');
  assert.equal(requiredFor(false, c), 'none');
  assert.equal(requiredFor(false, { ...c, requiredByException: 2 }), 'exceptions');
});

test('override warning: an admin set to optional / off / inherit-without-rule loses the requirement', () => {
  const f = { users: 'optional' as const, admins: 'required' as const };
  assert.equal(overrideLeavesAdminWithoutMfa(f, 'HELP_DESK', 'optional'), true);
  assert.equal(overrideLeavesAdminWithoutMfa(f, 'HELP_DESK', 'inherit'), false);
  assert.equal(overrideLeavesAdminWithoutMfa({ ...f, admins: 'as_users' }, 'HELP_DESK', 'inherit'), true);
  assert.equal(overrideLeavesAdminWithoutMfa(f, 'USER', 'off'), false, 'plain users: no admin warning');
});

test('admin prompt: grace only; "Später" hides it for the day, never past the deadline', () => {
  const now = new Date(2026, 10, 21, 9, 0, 0);
  const grace = { state: 'grace', deadline: new Date(now.getTime() + 3.5 * 86_400_000).toISOString() };
  assert.equal(daysLeft(grace.deadline, now), 4);
  assert.equal(adminPromptVisible(grace, null, now), true);
  assert.equal(adminPromptVisible(grace, dayKey(now), now), false, 'dismissed today');
  assert.equal(adminPromptVisible(grace, dayKey(now), new Date(now.getTime() + 86_400_000)), true, 'back the next day');
  assert.equal(adminPromptVisible({ state: 'satisfied' }, null, now), false);
  assert.equal(adminPromptVisible({ state: 'required', deadline: grace.deadline }, null, now), false, 'after the deadline the server blocks');
  assert.equal(adminPromptVisible(null, null, now), false);
});
