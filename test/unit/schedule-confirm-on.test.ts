import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { CONFIRM_DELAYS_MS, ScheduleRuntime } from '../../lib/schedules/schedule-runtime';
import type { SchedulePlan } from '../../lib/schedules/schedule-types';
import { eventKeyFor } from '../../lib/schedules/schedule-bindings';
import type { DeviceCatalog } from '../../lib/device-catalog';
import type { FlowBridgeManager } from '../../lib/bridge/flow-bridge-manager';
import type { HomeyApiService } from '../../lib/homey-api-service';
import { validateSchedulePlan } from '../../lib/validation/plans';
import { ownsNothing, zoneLights } from '../support/fake-catalog';
import { settle } from '../support/deferred';
import { FakeTimers } from '../support/fake-timers';

/**
 * "Check that lights came on" (`SchedulePlan.confirmOn`).
 *
 * Reported from a real garden: a schedule's on boundary is one batch, and a
 * lamp that missed it stayed dark until tomorrow. These lamps hold state — an
 * accepted `onoff` write is what the next `getDevice` reads back — so a look
 * sees what a real Homey would, and each lamp can be told to fail its writes
 * or to ack them and do nothing.
 */

type Behaviour = 'ok' | 'fail' | 'ignore';

interface Lamp {
  id: string;
  on: boolean;
  dim: number;
  behaviour: Behaviour;
  /** Writes refused before the lamp starts behaving: a bridge reconnecting. */
  failFirst: number;
}

/** 2026-08-18 is a Tuesday; 20:00 UTC is 22:00 in Copenhagen, the window's start. */
const TUESDAY_2200 = Date.UTC(2026, 7, 18, 20, 0);

function lamp(id: string, over: Partial<Lamp> = {}): Lamp {
  return { id, on: false, dim: 0.5, behaviour: 'ok', failFirst: 0, ...over };
}

function plan(over: Partial<SchedulePlan> = {}): SchedulePlan {
  return {
    schemaVersion: 2,
    enabled: true,
    target: { kind: 'devices', deviceIds: ['g1', 'g2'] },
    entries: [{ id: 'a', onAt: 22 * 60, end: { kind: 'duration', minutes: 90 } }],
    days: null,
    managedFlows: [],
    confirmOn: true,
    ...over,
  };
}

function harness(lamps: Lamp[], schedule: SchedulePlan = plan()) {
  const timers = new FakeTimers(TUESDAY_2200);
  const writes: Array<{ deviceId: string; capability: string; value: unknown }> = [];
  const states: Array<{ state: string; detail?: any }> = [];
  const logs: string[] = [];
  const byId = (id: string) => lamps.find(l => l.id === id)!;

  const asCatalog = (l: Lamp) => ({
    id: l.id, name: l.id, zoneName: 'Garden', class: 'light', available: true,
    capabilities: ['onoff', 'dim'],
    capabilitiesObj: {
      onoff: { value: l.on },
      dim: { min: 0, max: 1, decimals: 2, value: l.dim },
    },
  });

  const handle = (id: string) => ({
    ...asCatalog(byId(id)),
    async setCapabilityValue({ capabilityId, value }: { capabilityId: string; value: unknown }) {
      const l = byId(id);
      writes.push({ deviceId: id, capability: capabilityId, value });
      if (l.failFirst > 0) { l.failFirst -= 1; throw new Error('Timeout after 10000ms'); }
      if (l.behaviour === 'fail') throw new Error('Timeout after 10000ms');
      if (l.behaviour === 'ignore') return;
      if (capabilityId === 'onoff') l.on = value as boolean;
      if (capabilityId === 'dim') { l.dim = value as number; if ((value as number) > 0) l.on = true; }
    },
    makeCapabilityInstance: () => ({ destroy: () => { /* unused */ } }),
  });

  const api = {
    credentials: { getStatus: () => ({ present: true, valid: true }) },
    async read() {
      // A fresh read each time, so a look sees what the lamp is NOW.
      return { devices: { getDevice: async ({ id }: { id: string }) => handle(id) } };
    },
    track: (unsubscribe: unknown) => unsubscribe,
  } as unknown as HomeyApiService;

  const catalog = {
    async device(id: string) { const l = lamps.find(x => x.id === id); return l && asCatalog(l); },
    async devicesInZone() { return lamps.map(asCatalog); },
    lightsInZone: zoneLights(async () => lamps.map(asCatalog)),
    isOwnDevice: ownsNothing,
  } as unknown as DeviceCatalog;

  const bridge = {
    reconcile: async (_id: string, pass: () => Promise<unknown>) => pass(),
    async sync() {
      return { references: [], created: 0, deleted: 0, reused: 0, unsupported: [], userEdited: [], staleReplacements: [] };
    },
    async removeAll() { return 0; },
  } as unknown as FlowBridgeManager;

  const runtime = new ScheduleRuntime('sched-1', schedule, {
    api, catalog, bridge,
    timeCard: async () => ({ card: null, candidates: [] }) as any,
    timezone: () => 'Europe/Copenhagen',
    displayName: () => 'Garden schedule',
    timers,
    log: (...args: unknown[]) => logs.push(args.join(' ')),
    onStateChange: (state, detail) => states.push({ state, detail }),
    onPlanChange: async () => { /* the device's job */ },
  });

  const onWrites = (id: string) => writes.filter(w => w.deviceId === id && w.capability === 'onoff').length;
  /** Fire the on boundary, then let the first batch drain. */
  const fireOn = async () => {
    assert.equal(runtime.handleEvent(eventKeyFor('a', 'on')).accepted, true);
    await settle(12);
    await timers.advanceAsync(1_000);
  };
  /** Advance to `ms` after the boundary, settling every look on the way. */
  const until = async (ms: number) => {
    const target = TUESDAY_2200 + ms;
    while (timers.now() < target) {
      await timers.advanceAsync(Math.min(500, target - timers.now()));
      await settle(12);
    }
  };
  const last = () => runtime.diagnostics().confirmOn.last;

  return { runtime, timers, writes, states, logs, onWrites, fireOn, until, last };
}

const FIRST = CONFIRM_DELAYS_MS[0]!;
const VERDICT = CONFIRM_DELAYS_MS[CONFIRM_DELAYS_MS.length - 1]! + FIRST;

describe('a schedule that checks its lights came on', () => {
  test('off by default: nothing is armed, and nothing is resent', async () => {
    const { confirmOn: _off, ...without } = plan();
    const g1 = lamp('g1', { failFirst: 1 });
    const h = harness([g1, lamp('g2')], without);
    await h.runtime.startWithoutFlows();
    await h.fireOn();
    const pending = h.timers.pending;
    await h.until(VERDICT + 60_000);

    assert.equal(h.onWrites('g1'), 1, 'the one failed write is all g1 ever got');
    assert.equal(g1.on, false);
    assert.equal(h.last(), null);
    assert.equal(h.runtime.diagnostics().confirmOn.enabled, false);
    assert.ok(pending <= 1, 'no confirmation timer beside the queue');
  });

  test('every lamp on at the first look ends it, and nothing is resent', async () => {
    const h = harness([lamp('g1'), lamp('g2')]);
    await h.runtime.startWithoutFlows();
    await h.fireOn();
    await h.until(FIRST + 1_000);

    assert.deepEqual([h.onWrites('g1'), h.onWrites('g2')], [1, 1]);
    assert.equal(h.last()?.outcome, 'all_on');
    assert.equal(h.last()?.resends, 0);
    await h.until(VERDICT + 60_000);
    assert.deepEqual([h.onWrites('g1'), h.onWrites('g2')], [1, 1], 'and nothing later');
  });

  test('a lamp whose write failed is resent at the first look, and comes on', async () => {
    const g1 = lamp('g1', { failFirst: 1 });
    const h = harness([g1, lamp('g2')]);
    await h.runtime.startWithoutFlows();
    await h.fireOn();
    assert.equal(g1.on, false);

    await h.until(FIRST - 1_000);
    assert.equal(h.onWrites('g1'), 1, 'nothing before the first look');

    await h.until(FIRST + 2_000);
    assert.equal(h.onWrites('g1'), 2);
    assert.equal(g1.on, true);
    assert.equal(h.onWrites('g2'), 1, 'a lamp that came on is never resent');

    await h.until(CONFIRM_DELAYS_MS[1]! + 1_000);
    assert.equal(h.last()?.outcome, 'all_on');
    assert.equal(h.last()?.resends, 1);
  });

  test('a lamp that never comes on is resent three times, then the tile says so', async () => {
    const g1 = lamp('g1', { behaviour: 'ignore' });
    const h = harness([g1, lamp('g2')]);
    await h.runtime.startWithoutFlows();
    await h.fireOn();
    await h.until(VERDICT + 2_000);

    assert.equal(h.onWrites('g1'), 1 + CONFIRM_DELAYS_MS.length);
    assert.equal(h.last()?.outcome, 'gave_up');
    assert.deepEqual(h.last()?.missing, ['g1']);
    const final = h.states.at(-1)!;
    assert.equal(final.state, 'partial');
    assert.equal(final.detail.key, 'state.someLightsDidNotTurnOn');
    assert.deepEqual(final.detail.tokens, { missed: 1, count: 2 });

    await h.until(VERDICT + 30 * 60_000);
    assert.equal(h.onWrites('g1'), 1 + CONFIRM_DELAYS_MS.length, 'and then it stops');
  });

  test('a lamp seen on once is left alone, even if somebody switches it off', async () => {
    const g1 = lamp('g1');
    const h = harness([g1, lamp('g2', { behaviour: 'ignore' })]);
    await h.runtime.startWithoutFlows();
    await h.fireOn();
    await h.until(FIRST + 1_000);
    assert.equal(g1.on, true);

    g1.on = false; // a person at the wall switch
    await h.until(VERDICT + 2_000);
    assert.equal(h.onWrites('g1'), 1, 'never resent');
  });

  test('a lamp whose whole batch failed is resent the window\'s brightness too', async () => {
    // Both writes of the on-plan refused: power, then the level.
    const g1 = lamp('g1', { failFirst: 2 });
    const h = harness([g1], plan({
      target: { kind: 'devices', deviceIds: ['g1'] },
      entries: [{ id: 'a', onAt: 22 * 60, end: { kind: 'duration', minutes: 90 }, brightness: 0.6 }],
    }));
    await h.runtime.startWithoutFlows();
    await h.fireOn();
    assert.equal(g1.on, false);
    assert.equal(g1.dim, 0.5);

    await h.until(FIRST + 3_000);
    assert.equal(g1.on, true);
    assert.equal(g1.dim, 0.6);
  });

  test('an off boundary cancels it, and nothing fires afterwards', async () => {
    const g1 = lamp('g1', { behaviour: 'ignore' });
    const h = harness([g1, lamp('g2')]);
    await h.runtime.startWithoutFlows();
    await h.fireOn();

    await h.runtime.testEntry('a', 'off');
    const before = h.onWrites('g1');
    await h.until(VERDICT + 60_000);
    assert.equal(h.onWrites('g1'), before);
    assert.equal(h.last()?.outcome, 'cancelled');
  });

  test('stop() disarms it synchronously, before anything it awaits', async () => {
    const h = harness([lamp('g1', { behaviour: 'ignore' }), lamp('g2')]);
    await h.runtime.startWithoutFlows();
    await h.fireOn();

    const stopping = h.runtime.stop();
    assert.equal(h.last()?.outcome, 'cancelled', 'before the first await');
    await stopping;
    assert.equal(h.timers.pending, 0, 'nothing left armed');
  });

  test('a plan change cancels it and clears what the last one missed', async () => {
    const h = harness([lamp('g1', { behaviour: 'ignore' }), lamp('g2')]);
    await h.runtime.startWithoutFlows();
    await h.fireOn();
    await h.until(VERDICT + 2_000);
    assert.equal(h.states.at(-1)!.state, 'partial');

    const { confirmOn: _off, ...without } = plan();
    await h.runtime.updatePlan(without);
    await settle(12);
    assert.notEqual(h.states.at(-1)!.state, 'partial');
  });

  test('catch-up arms it; a Test does not', async () => {
    const tested = harness([lamp('g1', { behaviour: 'ignore' })], plan({ target: { kind: 'devices', deviceIds: ['g1'] } }));
    await tested.runtime.startWithoutFlows();
    await tested.runtime.testEntry('a', 'on');
    await tested.until(VERDICT + 2_000);
    assert.equal(tested.onWrites('g1'), 1);
    assert.equal(tested.last(), null);

    // Catch-up only lights a room something will switch off again, so the
    // plan carries the window's off Flow reference.
    const caught = harness([lamp('g1', { behaviour: 'ignore' })], plan({
      target: { kind: 'devices', deviceIds: ['g1'] },
      managedFlows: [{
        flowId: 'f-off', bindingKey: eventKeyFor('a', 'off'), variantKey: 'at:23:30', fingerprint: 'time:x', managedVersion: 1, createdAt: 0,
      }],
    }));
    await caught.runtime.startWithoutFlows();
    await caught.runtime.catchUp();
    await caught.until(FIRST + 2_000);
    assert.equal(caught.onWrites('g1'), 2, 'the catch-up and one resend');
    assert.equal(caught.last()?.outcome, 'running');
    await caught.runtime.stop();
  });
});

describe('the stored option', () => {
  const stored = (over: Record<string, unknown>) => ({
    schemaVersion: 2, enabled: true, target: { kind: 'devices', deviceIds: ['g1'] },
    entries: [], days: null, managedFlows: [], ...over,
  });

  test('a plan stored before 1.1.0 loads with it off', () => {
    assert.equal('confirmOn' in validateSchedulePlan(stored({})), false);
  });

  test('only an exact true is kept; anything else means "not chosen"', () => {
    assert.equal(validateSchedulePlan(stored({ confirmOn: true })).confirmOn, true);
    for (const junk of [false, 'true', 1, null, {}]) {
      assert.equal('confirmOn' in validateSchedulePlan(stored({ confirmOn: junk })), false, String(junk));
    }
  });
});
