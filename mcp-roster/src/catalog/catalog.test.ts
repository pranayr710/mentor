/**
 * The catalog and the brief: the first two handoffs in the loop.
 *
 * Restored from the suite that lived in sentinel/src/modules/learn/learn.test.ts
 * before the split into three servers (commit 91de750 moved the code here but
 * deleted the tests), adapted to the current role-first catalog.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parsePlan, type Plan } from '../shared/plan.js';
import {
  catalogCoverage,
  CatalogParseError,
  findRole,
  parseCatalog,
  projectsForRole,
  roleIndex,
} from './catalog.js';
import { BriefParseError, checkScope, parseBrief, type Brief } from './brief.js';
import { bundledBrief, bundledCatalog, briefedSeats } from './fixtures.roster.js';
import { bundledPlan } from './fixtures.plans.js';

const pricingBrief = () => bundledBrief('pricing', 'backend') as Brief;
const safetyBrief = () => bundledBrief('safety-gear', 'cv') as Brief;

/** A plan with arbitrary labels, wired as a strict chain. */
function chain(labels: string[]): Plan {
  return parsePlan({
    schema: 'lumina.plan/v1',
    name: 'test',
    nodes: labels.map((label, i) => ({
      id: `n${i}`,
      type: 'component',
      label,
      position: { x: i * 200, y: 0 },
      data: {},
    })),
    edges: labels.slice(1).map((_, i) => ({ id: `e${i}`, source: `n${i}`, target: `n${i + 1}` })),
    order: labels.map((_, i) => `n${i}`),
    entry: ['n0'],
    terminal: [`n${labels.length - 1}`],
    cyclic: false,
    warnings: [],
  });
}

// ── the catalog ──────────────────────────────────────────────────────────────

test('catalog: the bundled one parses cleanly and every briefed seat really has a brief', () => {
  const catalog = bundledCatalog();
  assert.equal(catalog.warnings.length, 0, `catalog has warnings: ${catalog.warnings.join('; ')}`);

  for (const project of catalog.projects) {
    for (const role of project.roles) {
      const brief = bundledBrief(project.key, role.key);
      if (role.briefed) {
        assert.ok(brief, `${project.key}/${role.key} is marked briefed but has no brief`);
      } else {
        assert.equal(brief, null, `${project.key}/${role.key} has a brief but is not marked briefed`);
      }
    }
  }
});

test('catalog: coverage counts playable seats honestly rather than advertising all of them', () => {
  // "Playable" must mean a brief exists, not that the catalog says so.
  const coverage = catalogCoverage(bundledCatalog());
  assert.ok(coverage.seats >= coverage.playableSeats);
  assert.equal(coverage.playableSeats, briefedSeats().length);
});

test('catalog: a project in a domain that does not exist is dropped, not silently kept', () => {
  const catalog = parseCatalog({
    schema: 'mentor.catalog/v1',
    roles: [{ key: 'r', title: 'R' }],
    domains: [{ key: 'web-service', title: 'Web' }],
    projects: [{ key: 'orphan', domain: 'nope', why_exemplary: 'x', roles: [{ key: 'r', title: 'R' }] }],
  });
  // Unreachable through the choice the student makes, so keeping it would advertise a dead end.
  assert.equal(catalog.projects.length, 0);
  assert.match(catalog.warnings.join(' '), /domain "nope" is not in the catalog/);
});

test('catalog: a wrong schema throws rather than presenting an empty menu as a real one', () => {
  assert.throws(() => parseCatalog({ schema: 'nope/v1', domains: [], projects: [] }), CatalogParseError);
});

test('catalog: projects for a role list playable seats before roadmap ones', () => {
  const catalog = bundledCatalog();
  for (const archetype of catalog.roles) {
    const offers = projectsForRole(catalog, archetype.key);
    const firstRoadmap = offers.findIndex((o) => !o.role.briefed);
    if (firstRoadmap >= 0) {
      assert.ok(offers.slice(firstRoadmap).every((o) => !o.role.briefed), `${archetype.key}: briefed after roadmap`);
    }
  }
  const index = roleIndex(catalog);
  assert.equal(index.length, catalog.roles.length);
  assert.ok(index.every((r) => r.playable <= r.projects));
});

test('catalog: the pricing backend seat is findable and playable', () => {
  const offer = findRole(bundledCatalog(), 'pricing', 'backend');
  assert.ok(offer);
  assert.equal(offer.role.briefed, true);
  assert.equal(findRole(bundledCatalog(), 'pricing', 'no-such-role'), null);
});

// ── the brief ────────────────────────────────────────────────────────────────

test('brief: a role that owns nothing throws, because every later check is defined against owns', () => {
  assert.throws(
    () => parseBrief({ schema: 'mentor.brief/v1', project: 'p', role: 'r', owns: [] }),
    BriefParseError,
  );
});

test('brief: owning and being given the same component resolves to owned, with a warning', () => {
  const brief = parseBrief({
    schema: 'mentor.brief/v1',
    project: 'p',
    role: 'r',
    owns: [{ component: 'tax' }],
    given: [{ component: 'Tax', owned_by: 'someone' }],
  });
  assert.equal(brief.owns.length, 1);
  assert.equal(brief.given.length, 0, 'the contradiction must resolve one way, not both');
  assert.match(brief.warnings.join(' '), /both owns and given/);
});

test('brief: every bundled brief parses', () => {
  for (const { project, role } of briefedSeats()) {
    assert.ok(bundledBrief(project, role), `${project}/${role}`);
  }
});

// ── the scope check ──────────────────────────────────────────────────────────

test('scope: the bundled pricing plan covers the backend slice exactly', () => {
  const report = checkScope(pricingBrief(), bundledPlan('pricing')!);
  assert.equal(report.inScope, true, report.summary);
  assert.equal(report.coverage, 1);
  assert.deepEqual([...report.missing], []);
  assert.deepEqual([...report.outOfScope], []);
});

test("scope: drawing the receipt is caught as somebody else's job", () => {
  // `receipt` is a real component of the pricing project and belongs to frontend.
  const report = checkScope(pricingBrief(), chain(['validate', 'discount', 'tax', 'total', 'receipt']));
  assert.equal(report.inScope, false);
  assert.deepEqual([...report.outOfScope], ['receipt']);
  assert.match(report.summary, /receipt/);
});

test('scope: omitting an owned component is caught as missing, with its intent', () => {
  const report = checkScope(pricingBrief(), chain(['validate', 'discount', 'total']));
  assert.deepEqual([...report.missing], ['tax']);
  assert.equal(report.coverage, 0.75);
  const entry = report.entries.find((e) => e.label === 'tax');
  assert.equal(entry?.verdict, 'missing');
  assert.ok((entry?.note ?? '').length > 0, 'a missing component carries what it was for');
});

test('scope: a given component drawn as a boundary is correct practice, not a problem', () => {
  const report = checkScope(safetyBrief(), bundledPlan('safety-gear')!);
  assert.deepEqual([...report.boundary], ['camera feed'], 'camera feed is owned by platform');
  assert.equal(report.inScope, true, report.summary);
  const entry = report.entries.find((e) => e.label === 'camera feed');
  assert.equal(entry?.verdict, 'boundary');
  assert.match(entry?.note ?? '', /platform owns this/i);
});

test('scope: renaming a box with different spacing and case still matches, the same key drift uses', () => {
  const report = checkScope(safetyBrief(), chain(['Detect_Person', 'check helmet', 'ALERT']));
  assert.deepEqual([...report.missing], []);
  assert.deepEqual([...report.outOfScope], []);
});
