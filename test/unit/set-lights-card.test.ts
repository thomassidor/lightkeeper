import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  eligibleTargets,
  intentsFor,
  isPowerChoice,
  manualChoiceOf,
  planSetLights,
  settingsFrom,
  LEAVE_ALONE,
  type ColourSource,
  type ValueSource,
} from '../../lib/flow/set-lights';
import {
  lightChoices,
  matching,
  parseTargetChoice,
  sourceChoices,
  targetChoiceId,
} from '../../lib/flow/flow-arguments';
import { FlowLightWriter } from '../../lib/flow/light-writer';
import { VALUE_CAPABILITIES } from '../../lib/runtime/published-values';
import { ownsNothing, zoneLights } from '../support/fake-catalog';
import type { CatalogDevice, DeviceCatalog } from '../../lib/device-catalog';
import type { HomeyApiService, Unsubscribe } from '../../lib/homey-api-service';
import { FakeTimers } from '../support/fake-timers';
import { deferred, settle } from '../support/deferred';

/**
 * The `set_lights` card: colour from one Lightkeeper device, brightness from
 * another, into one ordered write.
 *
 * Two promises here are the reason this file exists rather than a couple of
 * assertions bolted onto an existing suite.
 *
 *  - **A lamp that is off is written to only when "switch them on" was chosen.**
 *    It cannot be enforced on the writes, because the write that breaks it is a
 *    `dim` — which carries no `onoff` and turns the lamp on anyway (platform
 *    §12, twenty-five of twenty-five). So it is enforced on the targets, and
 *    the end-to-end test below is what proves the filter is actually the one
 *    the planner is handed.
 *  - **A source device that is gone refuses the whole pass.** Half a set of
 *    settings — the right brightness in last week's colour — is the outcome a
 *    Flow card's untrusted arguments can produce and nothing would report.
 */

function source(values: Record<string, unknown>): ValueSource {
  return { publishedValues: () => values as any };
}

function curve(
  values: Record<string, unknown>,
  color?: { hue: number; saturation: number },
): ColourSource {
  return {
    publishedValues: () => values as any,
    currentValue: () => (color ? { color } : {}),
  };
}

describe('what the card decides to set', () => {
  test('colour comes from one device and brightness from another', () => {
    const plan = planSetLights({
      colour: curve({ [VALUE_CAPABILITIES.temperature]: 0.86 }),
      brightness: source({ [VALUE_CAPABILITIES.brightness]: 0.26 }),
      missing: [],
    }, 'on');

    assert.equal(plan.refused, undefined);
    assert.deepEqual(plan.intents, [
      { type: 'power', value: true },
      { type: 'temperature_absolute', value: 0.86 },
      { type: 'brightness_absolute', value: 0.26 },
    ]);
  });

  test('the brightness is the device value, not the perceptual one', () => {
    // The board publishes what a lamp is addressed with, so the number that
    // reaches the planner is the same one a user could have dragged into
    // Homey's own "Dim to" as a tag. The two must not be able to disagree.
    const settings = settingsFrom({
      colour: null,
      brightness: source({ [VALUE_CAPABILITIES.brightness]: 0.26 }),
      missing: [],
    });
    assert.equal(settings.brightness, 0.26);
    assert.equal(settings.temperature, null);
  });

  test('a palette colour wins over the colour temperature beside it', () => {
    // Both are always present on a coloured stretch — the warmth is what the
    // lamps with no colour capability get (platform §12) — and a lamp told both
    // ends up wherever its mode handling leaves it.
    const plan = planSetLights({
      colour: curve({ [VALUE_CAPABILITIES.temperature]: 0.86 }, { hue: 0.11, saturation: 0.75 }),
      brightness: null,
      missing: [],
    }, 'only_on');

    assert.deepEqual(plan.intents, [
      { type: 'color_absolute', hue: 0.11, saturation: 0.75 },
    ]);
  });

  test('one source alone is a complete answer', () => {
    const plan = planSetLights({
      colour: null,
      brightness: source({ [VALUE_CAPABILITIES.brightness]: 0.4 }),
      missing: [],
    }, 'only_on');

    assert.deepEqual(plan.intents, [{ type: 'brightness_absolute', value: 0.4 }]);
  });

  test('a device that has published nothing sets nothing', () => {
    // A runtime that has not ticked yet, or one whose curve carries no
    // brightness because the user did not ask it to adjust one.
    const plan = planSetLights({
      colour: curve({ [VALUE_CAPABILITIES.temperature]: null }),
      brightness: source({ [VALUE_CAPABILITIES.brightness]: null }),
      missing: [],
    }, 'only_on');

    assert.deepEqual(plan.intents, []);
    assert.match(plan.refused ?? '', /nothing was chosen to set/);
  });

  test('but switching them on is still something to do', () => {
    const plan = planSetLights({ colour: null, brightness: null, missing: [] }, 'on');
    assert.deepEqual(plan.intents, [{ type: 'power', value: true }]);
    assert.equal(plan.refused, undefined);
  });

  test('a source that is no longer there refuses the whole pass', () => {
    const plan = planSetLights({
      colour: null,
      brightness: source({ [VALUE_CAPABILITIES.brightness]: 0.26 }),
      missing: ['lk-curve-gone'],
    }, 'on');

    assert.deepEqual(plan.intents, []);
    assert.match(plan.refused ?? '', /lk-curve-gone/);
  });

  test('the power choice is validated, never cast', () => {
    assert.equal(isPowerChoice('on'), true);
    assert.equal(isPowerChoice('only_on'), true);
    assert.equal(isPowerChoice('leave'), false);
    assert.equal(isPowerChoice(undefined), false);
    assert.equal(isPowerChoice(1), false);
  });

  test('intentsFor puts the switch first, so the queue can order around it', () => {
    const intents = intentsFor(
      { brightness: 0.3, temperature: 0.8, colour: null }, 'on',
    );
    assert.equal(intents[0]?.type, 'power');
  });
});

describe('which lights a pass may touch', () => {
  const lights = ['a', 'b', 'c'];
  const on = new Set(['a']);

  test('"only lights already on" drops the lamps that are off', () => {
    assert.deepEqual(eligibleTargets(lights, 'only_on', id => on.has(id)), ['a']);
  });

  test('"switch them on" keeps every one of them', () => {
    assert.deepEqual(eligibleTargets(lights, 'on', id => on.has(id)), ['a', 'b', 'c']);
  });

  test('a lamp whose state is unknown counts as off', () => {
    // This runs after a live refresh, so unknown means the lamp did not answer.
    assert.deepEqual(eligibleTargets(lights, 'only_on', () => false), []);
  });
});

describe('what the card offers to choose from', () => {
  const device = (over: Partial<CatalogDevice> & { id: string }): CatalogDevice => ({
    name: over.id,
    class: 'light',
    virtualClass: null,
    zone: 'z1',
    zoneName: 'Living room',
    driverId: null,
    ownerUri: null,
    ownerName: 'Test',
    available: true,
    capabilities: ['onoff', 'dim'],
    capabilitiesObj: {},
    ...over,
  });

  function catalog(devices: CatalogDevice[], zones: { id: string; name: string }[]): DeviceCatalog {
    return {
      lightCandidates: async () => devices,
      allZones: async () => zones,
      device: async (id: string) => devices.find(d => d.id === id),
      devicesInZone: async () => devices,
      lightsInZone: zoneLights(async () => devices),
      isOwnDevice: ownsNothing,
    } as unknown as DeviceCatalog;
  }

  test('rooms come first, and only rooms with a light in them', async () => {
    const choices = await lightChoices(
      catalog(
        [device({ id: 'l1', name: 'Reading lamp', zone: 'z1' })],
        [{ id: 'z1', name: 'Living room' }, { id: 'z2', name: 'Garage' }],
      ),
      { room: 'Every light in this room' },
    );

    assert.deepEqual(choices.map(c => c.name), ['Living room', 'Reading lamp']);
  });

  test('a chosen room survives a lamp being added to it later', () => {
    const spec = parseTargetChoice(targetChoiceId({ kind: 'zone', zoneId: 'z1', includeSubzones: true }));
    assert.deepEqual(spec, { kind: 'zone', zoneId: 'z1', includeSubzones: true });
  });

  test('a chosen light round-trips as an explicit list', () => {
    assert.deepEqual(
      parseTargetChoice(targetChoiceId({ kind: 'devices', deviceIds: ['l1'] })),
      { kind: 'devices', deviceIds: ['l1'] },
    );
  });

  /**
   * A Flow argument is user-editable like every other one, and a spec invented
   * from a malformed id is a write to lights nobody chose.
   */
  test('anything unrecognisable is refused rather than guessed at', () => {
    for (const junk of [undefined, null, '', 'z1', 'zone:', 'devices:', 'devices:,,', 42, {}]) {
      assert.equal(parseTargetChoice(junk), null, `${JSON.stringify(junk)} should be refused`);
    }
  });

  test('"leave it alone" is the first row of both source pickers', () => {
    const choices = sourceChoices(
      [{ id: 'lk-b', name: 'Bedroom' }, { id: 'lk-a', name: 'Attic' }],
      { leaveAlone: 'Leave it alone', leaveAloneHint: 'Do not set this at all' },
    );

    assert.equal(choices[0]?.id, LEAVE_ALONE);
    assert.deepEqual(choices.slice(1).map(c => c.name), ['Attic', 'Bedroom']);
  });

  test('typing filters on the name and the room alike', () => {
    const all = [
      { id: '1', name: 'Reading lamp', description: 'Living room' },
      { id: '2', name: 'Ceiling', description: 'Hall' },
    ];
    assert.deepEqual(matching(all, 'liv').map(c => c.id), ['1']);
    assert.deepEqual(matching(all, 'CEIL').map(c => c.id), ['2']);
    assert.deepEqual(matching(all, '  ').map(c => c.id), ['1', '2']);
  });
});

/**
 * End to end, through the real resolver, the real cache, the real planner and
 * the real write queue — with only Homey faked.
 *
 * The pure tests above prove the filter is right. This is what proves it is the
 * filter the planner is actually handed, which is the half a refactor could
 * quietly undo.
 */
describe('a pass, all the way to the lamps', () => {
  /**
   * `states` is what the CATALOG says; `live` overrides what a fresh
   * `getDevice` read says, for the lamp whose state changed since the catalog
   * last heard — which is the reason the pass refreshes at all. Absent, the two
   * agree. `undefined` in either is a lamp that has never reported `onoff`.
   */
  function rig(
    states: Record<string, boolean | undefined>,
    live: Record<string, boolean | undefined> = {},
  ) {
    const written: Array<{ id: string; capability: string; value: unknown }> = [];

    const devices: CatalogDevice[] = Object.keys(states).map(id => ({
      id,
      name: id,
      class: 'light',
      virtualClass: null,
      zone: 'z1',
      zoneName: 'Living room',
      driverId: null,
      ownerUri: null,
      ownerName: 'Test',
      available: true,
      capabilities: ['onoff', 'dim', 'light_temperature'],
      capabilitiesObj: {
        onoff: { value: states[id] },
        dim: { value: 0.5, min: 0, max: 1, decimals: 2 },
        light_temperature: { value: 0.5, min: 0, max: 1, decimals: 2 },
      },
    }));

    const handles = new Map(devices.map(device => [device.id, {
      capabilitiesObj: device.id in live
        ? { ...device.capabilitiesObj, onoff: { value: live[device.id] } }
        : device.capabilitiesObj,
      async setCapabilityValue({ capabilityId, value }: any) {
        written.push({ id: device.id, capability: capabilityId, value });
      },
      makeCapabilityInstance: () => ({ destroy: () => {} }),
    }]));

    const catalog = {
      lightCandidates: async () => devices,
      allZones: async () => [{ id: 'z1', name: 'Living room' }],
      device: async (id: string) => devices.find(d => d.id === id),
      devicesInZone: async () => devices,
      lightsInZone: zoneLights(async () => devices),
      isOwnDevice: ownsNothing,
    } as unknown as DeviceCatalog;

    const api = {
      async read() {
        return { devices: { getDevice: async ({ id }: any) => handles.get(id) } };
      },
      track: (unsubscribe: Unsubscribe) => unsubscribe,
    } as unknown as HomeyApiService;

    const writer = new FlowLightWriter({ api, catalog, log: () => {} });
    return { writer, written };
  }

  const SPEC = { kind: 'zone', zoneId: 'z1', includeSubzones: true } as const;

  test('two devices, one burst, every lamp in the room', async () => {
    const { writer, written } = rig({ 'lamp-on': true, 'lamp-off': false });

    const result = await writer.apply(SPEC, planSetLights({
      colour: curve({ [VALUE_CAPABILITIES.temperature]: 0.86 }),
      brightness: source({ [VALUE_CAPABILITIES.brightness]: 0.26 }),
      missing: [],
    }, 'on'), 'on');
    await writer.destroy();

    assert.equal(result.refused, undefined);
    assert.ok(result.writes > 0);
    // Both lamps, and the switch went out before the level on each of them.
    for (const id of ['lamp-on', 'lamp-off']) {
      const forLamp = written.filter(w => w.id === id).map(w => w.capability);
      assert.ok(forLamp.includes('onoff'), `${id} should have been switched on`);
      assert.ok(forLamp.indexOf('onoff') < forLamp.indexOf('dim'), `${id}: onoff before dim`);
      assert.ok(forLamp.includes('light_temperature'));
    }
    assert.deepEqual(
      written.filter(w => w.id === 'lamp-on' && w.capability === 'dim').map(w => w.value),
      [0.26],
    );
  });

  test('"only lights already on" never writes to a lamp that is off', async () => {
    const { writer, written } = rig({ 'lamp-on': true, 'lamp-off': false });

    const result = await writer.apply(SPEC, planSetLights({
      colour: null,
      brightness: source({ [VALUE_CAPABILITIES.brightness]: 0.26 }),
      missing: [],
    }, 'only_on'), 'only_on');
    await writer.destroy();

    assert.deepEqual(written.map(w => w.id), ['lamp-on']);
    assert.equal(result.skipped, 1);
  });

  test('and writes nothing at all when every lamp is off', async () => {
    const { writer, written } = rig({ 'lamp-off': false });

    const result = await writer.apply(SPEC, planSetLights({
      colour: null,
      brightness: source({ [VALUE_CAPABILITIES.brightness]: 0.26 }),
      missing: [],
    }, 'only_on'), 'only_on');
    await writer.destroy();

    assert.deepEqual(written, []);
    assert.match(result.refused ?? '', /none of the chosen lights are on/);
  });

  test('"only lights already on" never writes to a lamp whose state is unknown', async () => {
    // A lamp that has never reported `onoff` (catalog AND live read both
    // silent) is counted as off. Counting it as on would hand the planner a
    // `dim` for it — which turns an off lamp on (platform §12), the one thing
    // this choice promises not to do. The pure test above pins
    // `eligibleTargets`; this pins the predicate the writer actually passes it.
    const { writer, written } = rig({ 'lamp-on': true, 'lamp-silent': undefined });

    const result = await writer.apply(SPEC, planSetLights({
      colour: null,
      brightness: source({ [VALUE_CAPABILITIES.brightness]: 0.26 }),
      missing: [],
    }, 'only_on'), 'only_on');
    await writer.destroy();

    assert.deepEqual(written, [{ id: 'lamp-on', capability: 'dim', value: 0.26 }]);
    assert.equal(result.skipped, 1);
  });

  test('a lamp switched off since the catalog last heard is read live, and left alone', async () => {
    // The catalog is cached (platform §15), so a lamp switched off by hand a
    // minute ago can still read as on there. The pass refreshes every lamp with
    // a live read before deciding who is on, and the live answer wins.
    const { writer, written } = rig(
      { 'lamp-on': true, 'lamp-stale': true },
      { 'lamp-stale': false },
    );

    const result = await writer.apply(SPEC, planSetLights({
      colour: null,
      brightness: source({ [VALUE_CAPABILITIES.brightness]: 0.26 }),
      missing: [],
    }, 'only_on'), 'only_on');
    await writer.destroy();

    assert.deepEqual(written, [{ id: 'lamp-on', capability: 'dim', value: 0.26 }]);
    assert.equal(result.skipped, 1);
  });

  test('a refused plan never reaches a lamp', async () => {
    const { writer, written } = rig({ 'lamp-on': true });

    const result = await writer.apply(SPEC, planSetLights({
      colour: null,
      brightness: source({ [VALUE_CAPABILITIES.brightness]: 0.26 }),
      missing: ['lk-gone'],
    }, 'on'), 'on');
    await writer.destroy();

    assert.deepEqual(written, []);
    assert.match(result.refused ?? '', /lk-gone/);
  });
});

describe('the card\'s writer, torn down', () => {
  /**
   * `lights.destroy()` is the last thing `onUninit` asks of the card, and the
   * writer is the one lamp-writing queue no runtime owns: it may name lights no
   * device targets, so nothing else will ever stop it. "Nothing survives
   * teardown" means a pass caught mid-flight by uninit finishes the ONE write
   * Homey already has and sends nothing after it, leaves no timer armed on the
   * writer's clock, and lets go of the client-replacement hook its adapter
   * took when it was built.
   */
  test('destroy() mid-pass stops the queue, arms nothing and releases the adapter', async () => {
    const timers = new FakeTimers();
    const started: string[] = [];
    const replacements = new Set<() => void>();
    const device: CatalogDevice = {
      id: 'lamp', name: 'lamp', class: 'light', virtualClass: null, zone: 'z1', zoneName: 'Living room',
      driverId: null, ownerUri: null, ownerName: 'Test', available: true,
      capabilities: ['onoff', 'dim', 'light_temperature'],
      capabilitiesObj: {
        onoff: { value: true },
        dim: { value: 0.5, min: 0, max: 1, decimals: 2 },
        light_temperature: { value: 0.5, min: 0, max: 1, decimals: 2 },
      },
    };
    const gate = deferred();
    const handle = {
      capabilitiesObj: device.capabilitiesObj,
      async setCapabilityValue({ capabilityId }: { capabilityId: string }) {
        started.push(capabilityId);
        await gate.promise;
      },
      makeCapabilityInstance: () => ({ destroy: () => {} }),
    };
    const catalog = {
      device: async () => device,
      devicesInZone: async () => [device],
      lightsInZone: zoneLights(async () => [device]),
      isOwnDevice: ownsNothing,
    } as unknown as DeviceCatalog;
    const api = {
      async read() { return { devices: { getDevice: async () => handle } }; },
      track: (unsubscribe: Unsubscribe) => unsubscribe,
      onReadReplacement: (listener: () => void) => {
        replacements.add(listener);
        return () => { replacements.delete(listener); };
      },
    } as unknown as HomeyApiService;
    const writer = new FlowLightWriter({ api, catalog, log: () => {}, timers });
    assert.equal(replacements.size, 1, 'the adapter registers on construction');

    const applying = writer.apply({ kind: 'zone', zoneId: 'z1', includeSubzones: true }, planSetLights({
      colour: curve({ [VALUE_CAPABILITIES.temperature]: 0.86 }),
      brightness: source({ [VALUE_CAPABILITIES.brightness]: 0.26 }),
      missing: [],
    }, 'on'), 'on');
    await settle(12);
    assert.equal(started.length, 1, 'one write is with Homey, the rest of the burst is queued behind it');

    await writer.destroy();
    gate.resolve();
    await applying;
    timers.advance(10_000); await settle(12);

    assert.equal(started.length, 1, 'nothing queued behind it was sent after destroy()');
    assert.equal(timers.pending, 0);
    assert.equal(replacements.size, 0);
  });
});

describe('the card leaves a light changed by hand alone', () => {
  /**
   * The Activity Room case (26 November 2026): a motion Flow re-fired this card
   * every few seconds, and every time somebody set a lamp by hand the next
   * motion report put it back. The writer now watches what it set, and a
   * change nobody here wrote holds that lamp back until it is switched off,
   * for four hours, or until a card set to "even if changed by hand" runs.
   *
   * The reports are fired through the real subscription the writer makes, and
   * through the real cache, so the forgiveness rules under test are the ones
   * the runtimes use rather than a copy.
   */
  type Listener = (value: unknown) => void;

  function rig(ids: string[]) {
    const timers = new FakeTimers();
    const written: Array<{ id: string; capability: string; value: unknown }> = [];
    const listeners = new Map<string, Listener>();
    const logs: string[] = [];

    const devices: CatalogDevice[] = ids.map(id => ({
      id, name: id, class: 'light', virtualClass: null, zone: 'z1', zoneName: 'Living room',
      driverId: null, ownerUri: null, ownerName: 'Test', available: true,
      capabilities: ['onoff', 'dim', 'light_temperature', 'light_hue', 'light_saturation'],
      capabilitiesObj: {
        onoff: { value: true },
        dim: { value: 0.5, min: 0, max: 1, decimals: 2 },
        light_temperature: { value: 0.5, min: 0, max: 1, decimals: 2 },
        light_hue: { value: 0.1, min: 0, max: 1, decimals: 2 },
        light_saturation: { value: 0.5, min: 0, max: 1, decimals: 2 },
      },
    }));
    const handles = new Map(devices.map(device => [device.id, {
      capabilitiesObj: device.capabilitiesObj,
      async setCapabilityValue({ capabilityId, value }: any) {
        written.push({ id: device.id, capability: capabilityId, value });
      },
      makeCapabilityInstance: (capability: string, listener: Listener) => {
        listeners.set(`${device.id}:${capability}`, listener);
        return { destroy: () => listeners.delete(`${device.id}:${capability}`) };
      },
    }]));
    const catalog = {
      device: async (id: string) => devices.find(d => d.id === id),
      devicesInZone: async () => devices,
      lightsInZone: zoneLights(async () => devices),
      isOwnDevice: ownsNothing,
    } as unknown as DeviceCatalog;
    const api = {
      async read() { return { devices: { getDevice: async ({ id }: any) => handles.get(id) } }; },
      track: (unsubscribe: Unsubscribe) => unsubscribe,
    } as unknown as HomeyApiService;
    const writer = new FlowLightWriter({ api, catalog, log: (...args) => logs.push(args.join(' ')), timers });

    const plan = planSetLights({
      colour: curve({ [VALUE_CAPABILITIES.temperature]: 0.86 }),
      brightness: source({ [VALUE_CAPABILITIES.brightness]: 0.26 }),
      missing: [],
    }, 'on');

    /** One card run, with the fake clock moving until the queue has drained. */
    async function fire(manual?: 'respect' | 'overrule') {
      written.length = 0;
      let done = false;
      const running = writer.apply(SPEC, plan, 'on', manual).finally(() => { done = true; });
      while (!done) await timers.advanceAsync(50);
      return running;
    }

    /** A lamp reporting, well after any settle window of our own write. */
    async function report(id: string, capability: string, value: unknown, afterMs = 5_000) {
      await timers.advanceAsync(afterMs);
      const listener = listeners.get(`${id}:${capability}`);
      assert.ok(listener, `${id} should be watched for ${capability}`);
      listener(value);
    }

    const lampsWritten = () => [...new Set(written.map(w => w.id))].sort();
    return { writer, fire, report, timers, lampsWritten, logs };
  }

  const SPEC = { kind: 'zone', zoneId: 'z1', includeSubzones: true } as const;

  test('a lamp dimmed by hand is left alone by the next run; the others are still set', async () => {
    const { writer, fire, report, lampsWritten } = rig(['a', 'b']);
    await fire();
    assert.deepEqual(lampsWritten(), ['a', 'b']);

    await report('a', 'dim', 0.8);
    // A new value from the source, so lamp b has something to be written.
    const result = await fire();
    await writer.destroy();

    assert.deepEqual(lampsWritten().filter(id => id === 'a'), [], 'lamp a was changed by hand');
    assert.equal(result.held, 1);
  });

  test('and when every lamp that is on was changed by hand, the run writes nothing and says why', async () => {
    const { writer, fire, report, lampsWritten } = rig(['a']);
    await fire();
    await report('a', 'light_temperature', 0.2);

    const result = await fire();
    await writer.destroy();

    assert.deepEqual(lampsWritten(), []);
    assert.match(result.refused ?? '', /changed by hand/);
  });

  test('a colour picked by hand on a lamp the card only gave a white still counts', async () => {
    // The card never wrote `light_hue`, so there is no value to compare with;
    // any change the cache calls external is a person.
    const { writer, fire, report } = rig(['a']);
    await fire();
    await report('a', 'light_hue', 0.6);

    const result = await fire();
    await writer.destroy();
    assert.match(result.refused ?? '', /changed by hand/);
  });

  test('the echo of our own write, and a bridge rounding it, are not a person', async () => {
    const { writer, fire, report, timers } = rig(['a']);
    await fire();
    await report('a', 'dim', 0.26);
    await report('a', 'dim', 0.25);
    timers.advance(1);

    assert.deepEqual(writer.heldLamps(), []);
    await writer.destroy();
  });

  test('a report inside our own write\'s settle window is not a person', async () => {
    const { writer, fire, report } = rig(['a']);
    await fire();
    // A second after the burst: the lamp is still on its way to the write we
    // just sent, and a Hue transition reports where it is on the way.
    await report('a', 'dim', 0.4, 1_000);
    assert.deepEqual(writer.heldLamps(), []);

    // The same report five seconds later is a person.
    await report('a', 'dim', 0.8);
    assert.deepEqual(writer.heldLamps(), ['a']);
    await writer.destroy();
  });

  test('switching the lamp off ends it: the next run sets it again', async () => {
    const { writer, fire, report, lampsWritten } = rig(['a']);
    await fire();
    await report('a', 'dim', 0.8);
    await report('a', 'onoff', false);
    await report('a', 'onoff', true);

    await fire();
    await writer.destroy();
    assert.deepEqual(lampsWritten(), ['a']);
  });

  test('and so do four hours, counted from the change', async () => {
    const { writer, fire, report, timers, lampsWritten } = rig(['a']);
    await fire();
    await report('a', 'dim', 0.8);
    // Restating the change does not push the deadline out.
    await timers.advanceAsync(3 * 60 * 60 * 1000);
    await report('a', 'dim', 0.7);
    await timers.advanceAsync(60 * 60 * 1000);

    await fire();
    await writer.destroy();
    assert.deepEqual(lampsWritten(), ['a']);
  });

  test('"even if changed by hand" sets the lamp, and ends the record for the next run', async () => {
    const { writer, fire, report, lampsWritten } = rig(['a']);
    await fire();
    await report('a', 'dim', 0.8);

    const overruled = await fire('overrule');
    assert.deepEqual(lampsWritten(), ['a']);
    assert.equal(overruled.held, undefined);

    await report('a', 'dim', 0.8);
    // That was a fresh change by hand after the overrule, so it holds again.
    const after = await fire();
    await writer.destroy();
    assert.match(after.refused ?? '', /changed by hand/);
  });

  test('a card with no value for the choice — every card built before 1.1.1 — respects', () => {
    assert.equal(manualChoiceOf(undefined), 'respect');
    assert.equal(manualChoiceOf(''), 'respect');
    assert.equal(manualChoiceOf('respect'), 'respect');
    assert.equal(manualChoiceOf('overrule'), 'overrule');
  });
});

describe('the card still sees a change by hand that no report delivered', () => {
  /**
   * The same room two days on (28 November 2026): 1.1.1 was installed, and the
   * card still turned the lights down while somebody turned them up. Three
   * gaps, one test group each — the card rewrote unchanged lamps on every run
   * and so held its own settle window open; a change set aside inside one of
   * the cache's windows was never looked at again, because the next run's live
   * read made it the baseline; and the room's "Cieling Lamp" is a Homey GROUP,
   * which the card wrote and watched in place of the three spots in it.
   *
   * These lamps behave like lamps: a write moves the live value and echoes
   * 250 ms later, and a hand can move one with or without a report.
   */
  type Listener = (value: unknown) => void;
  const ECHO_MS = 250;

  function rig(
    lamps: Record<string, { on: boolean; dim: number }>,
    groups: Record<string, string[]> = {},
  ) {
    const timers = new FakeTimers();
    const written: Array<{ id: string; capability: string; value: unknown }> = [];
    const listeners = new Map<string, Listener>();
    const live = new Map<string, Record<string, unknown>>();

    const lamp = (id: string, values: Record<string, unknown>, groupMembers?: string[]): CatalogDevice => {
      live.set(id, { ...values });
      return {
        id, name: id, class: 'light', virtualClass: null, zone: 'z1', zoneName: 'Activity room',
        driverId: groupMembers ? 'homey:virtualdrivergroup:driver' : null,
        ownerUri: null, ownerName: 'Test', available: true,
        capabilities: ['onoff', 'dim', 'light_temperature'],
        capabilitiesObj: {
          onoff: { value: values.onoff },
          dim: { value: values.dim, min: 0, max: 1, decimals: 2 },
          light_temperature: { value: values.light_temperature, min: 0, max: 1, decimals: 2 },
        },
        ...(groupMembers ? { groupMembers } : {}),
      };
    };
    const devices: CatalogDevice[] = [
      ...Object.entries(lamps).map(([id, s]) => lamp(id, { onoff: s.on, dim: s.dim, light_temperature: 0.5 })),
      ...Object.entries(groups).map(([id, members]) =>
        lamp(id, { onoff: true, dim: 0.5, light_temperature: 0.5 }, members)),
    ];

    const fireListener = (id: string, capability: string, value: unknown) =>
      listeners.get(`${id}:${capability}`)?.(value);

    const handles = new Map(devices.map(device => [device.id, {
      get capabilitiesObj() {
        const values = live.get(device.id)!;
        return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, { value: v }]));
      },
      async setCapabilityValue({ capabilityId, value }: any) {
        written.push({ id: device.id, capability: capabilityId, value });
        live.get(device.id)![capabilityId] = value;
        timers.setTimeout(() => fireListener(device.id, capabilityId, value), ECHO_MS);
      },
      makeCapabilityInstance: (capability: string, listener: Listener) => {
        listeners.set(`${device.id}:${capability}`, listener);
        return { destroy: () => listeners.delete(`${device.id}:${capability}`) };
      },
    }]));
    const catalog = {
      device: async (id: string) => devices.find(d => d.id === id),
      devicesInZone: async () => devices,
      lightsInZone: zoneLights(async () => devices),
      isOwnDevice: ownsNothing,
    } as unknown as DeviceCatalog;
    const api = {
      async read() { return { devices: { getDevice: async ({ id }: any) => handles.get(id) } }; },
      track: (unsubscribe: Unsubscribe) => unsubscribe,
    } as unknown as HomeyApiService;
    const writer = new FlowLightWriter({ api, catalog, log: () => {}, timers });

    /** One card run, "switch them on", and the echoes it provokes delivered. */
    async function fire(spec: { kind: 'devices'; deviceIds: string[] } | typeof ZONE, brightness = 0.26) {
      written.length = 0;
      const plan = planSetLights({
        colour: curve({ [VALUE_CAPABILITIES.temperature]: 0.86 }),
        brightness: source({ [VALUE_CAPABILITIES.brightness]: brightness }),
        missing: [],
      }, 'on');
      let done = false;
      const running = writer.apply(spec, plan, 'on').finally(() => { done = true; });
      while (!done) await timers.advanceAsync(50);
      await timers.advanceAsync(ECHO_MS * 2);
      return running;
    }

    /** Somebody moves a lamp. `report: false` is a change no listener heard. */
    function hand(id: string, capability: string, value: unknown, { report = true } = {}) {
      live.get(id)![capability] = value;
      if (report) fireListener(id, capability, value);
    }

    /** The lamp itself says something, as a Hue bulb does seconds after coming on. */
    const lampSays = (id: string, capability: string, value: unknown) => hand(id, capability, value);

    const lampsWritten = () => [...new Set(written.map(w => w.id))].sort();
    return { writer, fire, hand, lampSays, timers, written, lampsWritten, live };
  }

  const ZONE = { kind: 'zone', zoneId: 'z1', includeSubzones: true } as const;
  const lamps = (...ids: string[]) => ({ kind: 'devices' as const, deviceIds: ids });

  test('a run that would change nothing writes nothing', async () => {
    // Every write opens a settle window in which a person reads as our echo,
    // so rewriting unchanged values on every motion report kept the card blind.
    const { writer, fire, written, timers } = rig({ a: { on: true, dim: 0.5 } });
    const first = await fire(lamps('a'));
    assert.ok(first.writes > 0);

    await timers.advanceAsync(10_000);
    const second = await fire(lamps('a'));
    await writer.destroy();

    assert.deepEqual(written, []);
    assert.equal(second.writes, 0);
    assert.equal(second.unchanged, 1);
    assert.equal(second.refused, undefined, 'the lights are where the card wants them: that is success');
  });

  test('a lamp already right on the first run is watched all the same', async () => {
    const { writer, fire, hand, timers, lampsWritten } = rig({ a: { on: true, dim: 0.26 } });
    // The temperature differs, so the lamp is written whole the first time...
    await fire(lamps('a'));
    await timers.advanceAsync(10_000);
    // ...and now matches, so it is left out — and a hand on it still counts.
    await fire(lamps('a'));
    await timers.advanceAsync(10_000);
    hand('a', 'dim', 0.8);

    await timers.advanceAsync(10_000);
    const result = await fire(lamps('a'), 0.2);
    await writer.destroy();
    assert.deepEqual(lampsWritten(), []);
    assert.match(result.refused ?? '', /changed by hand/);
  });

  test('turned up seconds after motion switched it on: caught on the next run', async () => {
    // The commonest gesture in the room. The report lands inside the cache's
    // power-settle window — or is the first report after power-on, which it
    // forgives for fifteen seconds — and is set aside. Before, the next run's
    // live read made 0.8 the baseline and wrote 0.26 straight over it.
    const { writer, fire, hand, timers, lampsWritten, live } = rig({ a: { on: false, dim: 0.26 } });
    await fire(lamps('a'));
    assert.equal(live.get('a')!.onoff, true);

    await timers.advanceAsync(1_500);
    hand('a', 'dim', 0.8);
    assert.deepEqual(writer.heldLamps(), [], 'set aside inside the window, as the runtimes do');

    await timers.advanceAsync(20_000);
    const result = await fire(lamps('a'));
    await writer.destroy();
    assert.deepEqual(lampsWritten(), []);
    assert.equal(live.get('a')!.dim, 0.8);
    assert.match(result.refused ?? '', /changed by hand/);
  });

  test('a change no report delivered is caught on the next run', async () => {
    const { writer, fire, hand, timers, lampsWritten } = rig({ a: { on: true, dim: 0.5 }, b: { on: true, dim: 0.5 } });
    await fire(lamps('a', 'b'));
    await timers.advanceAsync(10_000);
    hand('a', 'dim', 0.8, { report: false });

    await timers.advanceAsync(10_000);
    // A new brightness, so lamp b has something to be written.
    const result = await fire(lamps('a', 'b'), 0.2);
    await writer.destroy();
    assert.deepEqual(lampsWritten(), ['b']);
    assert.equal(result.held, 1);
  });

  test('a lamp that restored its own level after coming on is set again, not left alone', async () => {
    // Measured on the reference Homey: a Hue bulb reports the level it was
    // left at seconds after coming on. That is the lamp, not a person.
    const { writer, fire, lampSays, timers, lampsWritten } = rig({ a: { on: false, dim: 0.6 } });
    await fire(lamps('a'));
    await timers.advanceAsync(4_400);
    lampSays('a', 'dim', 0.6);

    await timers.advanceAsync(20_000);
    await fire(lamps('a'));
    await writer.destroy();
    assert.deepEqual(lampsWritten(), ['a']);
  });

  test('a lamp switched off forgets what it was seen holding', async () => {
    // Switched off and back on at the wall: it comes on at its own level, and
    // that is the lamp's power-on, not a hand.
    const { writer, fire, hand, lampSays, timers, lampsWritten } = rig({ a: { on: true, dim: 0.5 } });
    await fire(lamps('a'));
    await timers.advanceAsync(10_000);
    hand('a', 'onoff', false);
    await timers.advanceAsync(10_000);
    hand('a', 'onoff', true);
    lampSays('a', 'dim', 1);

    await timers.advanceAsync(20_000);
    await fire(lamps('a'));
    await writer.destroy();
    assert.deepEqual(lampsWritten(), ['a']);
  });

  test('a Homey group is written and watched as the lamps in it', async () => {
    const { writer, fire, hand, timers, lampsWritten } = rig(
      { s1: { on: true, dim: 0.5 }, s2: { on: true, dim: 0.5 } },
      { ceiling: ['s1', 's2'] },
    );
    await fire(lamps('ceiling'));
    assert.deepEqual(lampsWritten(), ['s1', 's2'], 'the spots, never the group itself');

    await timers.advanceAsync(10_000);
    // Turned up in the Hue app: the report is the SPOT's.
    hand('s1', 'dim', 0.8);

    await timers.advanceAsync(10_000);
    const result = await fire(lamps('ceiling'), 0.2);
    await writer.destroy();
    assert.deepEqual(lampsWritten(), ['s2'], 'one spot turned up does not stop the other following');
    assert.equal(result.held, 1);
  });

  test('a room that offers the group AND its spots writes each spot once', async () => {
    const { writer, fire, written } = rig(
      { s1: { on: true, dim: 0.5 }, s2: { on: true, dim: 0.5 } },
      { ceiling: ['s1', 's2'] },
    );
    await fire(ZONE);
    await writer.destroy();
    const dims = written.filter(w => w.capability === 'dim').map(w => w.id).sort();
    assert.deepEqual(dims, ['s1', 's2']);
  });

  test('a group whose members are all gone is written as itself', async () => {
    const { writer, fire, lampsWritten } = rig({}, { ceiling: ['gone-1', 'gone-2'] });
    await fire(lamps('ceiling'));
    await writer.destroy();
    assert.deepEqual(lampsWritten(), ['ceiling']);
  });
});
