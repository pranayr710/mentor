/**
 * Identity and the profile store. Restored from the pre-split registrar tests
 * (deleted in 91de750), adapted to the profile store that replaced the progress store.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExecutionContext } from '@nitrostack/core';

import { ANONYMOUS_ID, canReadOthers, resolveIdentity } from '../shared/identity.js';
import { MemoryProfileStore, openStore } from './store.js';
import { newProfile } from './profile.js';

const FIXED = () => '2026-07-25T12:00:00.000Z';
const asCtx = (auth?: unknown) => ({ auth }) as Pick<ExecutionContext, 'auth'>;

// ── identity ─────────────────────────────────────────────────────────────────

test('identity: no auth is a supported state, not a rejection', () => {
  // A judge connecting a client with no account must still be able to use the product.
  const id = resolveIdentity(asCtx(undefined));
  assert.equal(id.id, ANONYMOUS_ID);
  assert.equal(id.role, 'student');
  assert.equal(id.authenticated, false);
});

test('identity: an authenticated subject becomes the storage key, as a student by default', () => {
  const id = resolveIdentity(asCtx({ subject: 'student-42' }));
  assert.equal(id.id, 'student-42');
  assert.equal(id.authenticated, true);
  assert.equal(id.role, 'student');
});

test('identity: the instructor role is read from either scopes or claims', () => {
  for (const auth of [
    { subject: 'a', scopes: ['instructor'] },
    { subject: 'a', scopes: ['mentor:instructor'] },
    { subject: 'a', scopes: ['MENTOR.INSTRUCTOR'] },
    { subject: 'a', claims: { role: 'instructor' } },
    { subject: 'a', claims: { role: 'Instructor' } },
  ]) {
    assert.equal(resolveIdentity(asCtx(auth)).role, 'instructor', JSON.stringify(auth));
  }
});

test('identity: an unrelated scope such as "admin" does not grant instructor', () => {
  assert.equal(resolveIdentity(asCtx({ subject: 'a', scopes: ['read', 'write', 'admin'] })).role, 'student');
});

test('canReadOthers: an unauthenticated caller can never read other students, whatever it claims', () => {
  const forged = resolveIdentity(asCtx({ scopes: ['instructor'] })); // no subject
  assert.equal(forged.authenticated, false);
  assert.equal(canReadOthers(forged), false);
  assert.equal(canReadOthers(resolveIdentity(asCtx({ subject: 'x' }))), false);
  assert.equal(canReadOthers(resolveIdentity(asCtx({ subject: 'x', scopes: ['instructor'] }))), true);
});

test('identity: anonymous callers share one stable id, so their work is findable within a session', () => {
  assert.equal(resolveIdentity(asCtx(undefined)).id, resolveIdentity(asCtx({})).id);
});

// ── the store ────────────────────────────────────────────────────────────────

test('openStore: defaults to memory with no configuration at all, and says it is not durable', async () => {
  const { store, reason } = await openStore({}, FIXED);
  assert.equal(store.backend, 'memory');
  assert.equal(store.durable, false);
  assert.match(reason, /no configuration, no network and no secret/);
  store.close();
});

test('openStore: sqlite, when available, persists a profile across store instances', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mentor-store-'));
  const env = { PROFILE_STORE: 'sqlite', PROFILE_DB_PATH: join(dir, 'p.db') };
  try {
    const first = await openStore(env, FIXED);
    if (first.store.backend !== 'sqlite') {
      // A runtime without node:sqlite must fall back and say so, never throw.
      assert.equal(first.store.durable, false);
      assert.match(first.reason, /unavailable/);
      first.store.close();
      return;
    }
    assert.equal(first.store.durable, true);
    await first.store.save(newProfile('alice', 'Alice', FIXED()));
    first.store.close();

    const second = await openStore(env, FIXED);
    assert.equal((await second.store.load('alice'))?.handle, 'Alice');
    second.store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("store: a student's load never returns another student's profile", async () => {
  const store = new MemoryProfileStore(FIXED);
  await store.save(newProfile('alice', 'Alice', FIXED()));
  assert.equal(await store.load('bob'), null);

  // listAll does cross students, which is why the instructor check lives in the
  // tool layer. Asserted so nobody "fixes" it here and breaks the class view.
  const all = await store.listAll();
  assert.deepEqual(all.map((s) => s.student), ['alice']);
  store.close();
});
