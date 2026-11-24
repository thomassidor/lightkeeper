import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { MigrationError } from '../../lib/support/migrations';

import {
  DeviceLifecycle,
  type DeviceOwner,
  type DeviceRegistry,
  type DeviceRuntime,
  type PlanMigration,
} from '../../lib/devices/device-lifecycle';
import type { ControllerState, ManagedFlowReference, StateDetail } from '../../lib/profiles/controller-profile';
import { deferred, settle } from '../support/deferred';
import { ValueBoard, VALUE_CAPABILITIES, type PublishedValues } from '../../lib/runtime/published-values';
import { RETIRED_CONTROL_CAPABILITY, type ControlMode } from '../../lib/pairing/control-choice';
import type { Transition } from '../../lib/support/interpolate';

/**
 * The device layer's transactions.
 *
 * These are the tests that could not exist while this logic lived in a class
 * extending `Homey.Device`: `require('homey')` resolves only on a Homey, so the
 * ordering below was previously provable on hardware alone. The host here is a
 * Map and four counters.
 */

interface Plan {
  enabled: boolean;
  value: string;
  refs?: ManagedFlowReference[];
  /**
   * Set only by `planForRuntime`, so a test can tell a plan that reached the
   * runtime through the conversion hook from one handed over raw. This stands in
   * for a circadian light's two ends being expanded into points: the real shapes
   * are mutually incompatible, which is what makes the omission a type error now.
   */
  expanded?: true;
  /** The three flags behind "How Lightkeeper controls your lights". */
  preStage?: boolean;
  preStageLights?: string[];
  writesLights?: false;
  /** Absent on a type with no Transition — see `FakeOwner.transitionOf`. */
  transition?: Transition;
  /** A schedule's "Check that lights came on". See `FakeOwner.offersConfirmOn`. */
  confirmOn?: true;
}

interface FakeRuntime extends DeviceRuntime {
  plan: Plan;
  stopped: boolean;
  reconciles: number;
  /** Publish values as a real runtime does from inside a tick. */
  publish(values: PublishedValues): void;
}

const REF: ManagedFlowReference = {
  flowId: 'flow-1',
  bindingKey: 'k',
  variantKey: '',
  fingerprint: 'fp',
  managedVersion: 1,
  createdAt: 0,
};

class FakeRegistry implements DeviceRegistry<Plan, FakeRuntime> {
  readonly live = new Map<string, FakeRuntime>();
  /** Set to reject the NEXT register only. */
  failNext: Error | null = null;
  /** Held open by a test that needs to observe the mid-register window. */
  gate: Promise<void> | null = null;
  registers: Plan[] = [];
  /** Verdicts a register should emit through onStateChange before resolving. */
  emitOnRegister: Array<[ControllerState, StateDetail | undefined]> = [];
  /** Whether a register reports a plan change (reconciliation learning). */
  learnsRefs = true;
  /** What a newly started runtime settles on. */
  settlesOn: [ControllerState, StateDetail | undefined] = ['ready', undefined];

  async register(
    id: string,
    plan: Plan,
    onStateChange: (state: ControllerState, detail?: StateDetail) => void,
    onPlanChange: (plan: Plan) => Promise<void>,
    _displayName: () => string,
  ): Promise<FakeRuntime> {
    this.registers.push(plan);
    if (this.gate) await this.gate;
    if (this.failNext) {
      const error = this.failNext;
      this.failNext = null;
      throw error;
    }

    const board = new ValueBoard();
    const runtime: FakeRuntime = {
      plan,
      stopped: false,
      reconciles: 0,
      currentState: this.settlesOn[0],
      currentDetail: this.settlesOn[1],
      destroy: async () => { runtime.stopped = true; },
      updatePlan: async (next: Plan) => { runtime.plan = next; },
      reconcileFlows: async () => { runtime.reconciles += 1; },
      // The real board, not a stub: the gate it applies is half of what the
      // device layer's behaviour depends on.
      watchValues: (onValues) => board.watch(onValues),
      publish: (values) => board.set(values),
    };
    // Only what is running goes into the map — the managers' own rule.
    this.live.set(id, runtime);

    for (const [state, detail] of this.emitOnRegister) onStateChange(state, detail);
    if (this.learnsRefs) {
      // Reconciliation learning something about its own plan, as the real
      // runtimes do from inside start().
      runtime.plan = { ...plan, refs: [REF] };
      await onPlanChange(runtime.plan);
    }
    return runtime;
  }

  async unregister(id: string): Promise<void> {
    this.live.delete(id);
  }

  get(id: string): FakeRuntime | undefined {
    return this.live.get(id);
  }
}

class FakeOwner implements DeviceOwner<Plan, FakeRuntime> {
  readonly store = new Map<string, unknown>();
  readonly logs: string[] = [];
  available: boolean | null = null;
  unavailableText: string | null = null;
  capability: unknown = null;
  removedFlows: ManagedFlowReference[][] = [];
  /** Set to make the NEXT store write fail. */
  failStoreWrite: Error | null = null;
  migrateResult: PlanMigration<Plan> | Error | null = null;

  readonly storeKey = 'plan';
  readonly missingKey = 'state.noConfiguration';
  availableWhenDisabled = false;
  withPauseSwitch = true;
  valueCapabilities: readonly string[] = [];
  controlModes: readonly ControlMode[] = [];
  /** The device page's banner, and every change to it. */
  warning: string | null = null;
  readonly warnings: Array<string | null> = [];

  /** What the device currently carries. A real one starts from its manifest. */
  readonly capabilities = new Set<string>(['onoff']);
  readonly addedCapabilities: string[] = [];
  readonly removedCapabilities: string[] = [];
  /** Set to make the NEXT addCapability fail. */
  failAddCapability: Error | null = null;
  /**
   * Capabilities whose every add / remove fails. By id rather than "the next
   * call", so a test can fail one call in the MIDDLE of a sync and watch the
   * calls after it still happen.
   */
  readonly failAddFor = new Set<string>();
  readonly failRemoveFor = new Set<string>();
  /** Every value write, by capability — `capability` alone cannot see two. */
  readonly capabilityValues = new Map<string, unknown>();

  constructor(readonly registryImpl: FakeRegistry) {}

  getData(): any { return { id: 'lk-test-1' }; }
  getName(): string { return 'Test device'; }
  getStoreValue(key: string): any { return this.store.get(key); }

  async setStoreValue(key: string, value: unknown): Promise<unknown> {
    if (this.failStoreWrite) {
      const error = this.failStoreWrite;
      this.failStoreWrite = null;
      throw error;
    }
    this.store.set(key, value);
    return value;
  }

  async setAvailable(): Promise<void> {
    this.available = true;
    this.unavailableText = null;
  }

  async setUnavailable(message?: string): Promise<void> {
    this.available = false;
    this.unavailableText = message ?? null;
  }

  async setCapabilityValue(id: string, value: unknown): Promise<void> {
    this.capability = value;
    this.capabilityValues.set(id, value);
  }

  hasCapability(id: string): boolean { return this.capabilities.has(id); }

  async addCapability(id: string): Promise<void> {
    if (this.failAddCapability) {
      const error = this.failAddCapability;
      this.failAddCapability = null;
      throw error;
    }
    if (this.failAddFor.has(id)) throw new Error(`Homey would not add ${id}`);
    this.capabilities.add(id);
    this.addedCapabilities.push(id);
  }

  async removeCapability(id: string): Promise<void> {
    if (this.failRemoveFor.has(id)) throw new Error(`Homey would not remove ${id}`);
    this.capabilities.delete(id);
    this.removedCapabilities.push(id);
  }

  /** What Homey holds for the device's Settings, and every write to it. */
  settings: Record<string, unknown> = {};
  readonly settingsWrites: Array<Record<string, unknown>> = [];
  getSettings(): Record<string, unknown> { return { ...this.settings }; }
  async setSettings(settings: Record<string, unknown>): Promise<void> {
    this.settings = { ...this.settings, ...settings };
    this.settingsWrites.push({ ...settings });
  }

  transitionOf(plan: Plan): Transition | null { return plan.transition ?? null; }
  withTransition(plan: Plan, transition: Transition): Plan { return { ...plan, transition }; }

  /** True for the schedule-shaped owner only, as on the real device types. */
  offersConfirmOn = false;
  confirmOnOf(plan: Plan): boolean | null { return this.offersConfirmOn ? plan.confirmOn === true : null; }
  withConfirmOn(plan: Plan, confirmOn: boolean): Plan {
    const { confirmOn: _dropped, ...rest } = plan;
    return confirmOn ? { ...rest, confirmOn: true } : rest;
  }

  async setWarning(message: string | null): Promise<void> {
    this.warning = message;
    this.warnings.push(message);
  }

  async unsetWarning(): Promise<void> {
    this.warning = null;
    this.warnings.push(null);
  }

  log(...args: unknown[]): void { this.logs.push(args.join(' ')); }
  error(...args: unknown[]): void { this.logs.push(`ERROR ${args.join(' ')}`); }
  translate(key: string): string { return key; }

  async removeFlows(refs: ManagedFlowReference[]): Promise<number> {
    this.removedFlows.push(refs);
    return refs.length;
  }

  /** Recorded, because the delete path is what has to call it. */
  forgotJournal = 0;

  forgetFlowJournal(): void {
    this.forgotJournal += 1;
  }

  migrate(raw: unknown): PlanMigration<Plan> {
    if (this.migrateResult instanceof Error) throw this.migrateResult;
    if (this.migrateResult) return this.migrateResult;
    return { plan: raw as Plan, migrated: false, fromVersion: 1 };
  }

  registry(): DeviceRegistry<Plan, FakeRuntime> { return this.registryImpl; }

  /** Every plan `planForRuntime` was asked to convert, in order. */
  readonly convertedForRuntime: Plan[] = [];
  planForRuntime(plan: Plan): Plan {
    this.convertedForRuntime.push(plan);
    return { ...plan, expanded: true };
  }

  /** Every `base` planOf was handed, in order — null included. */
  readonly planOfBases: Array<Plan | null> = [];
  /**
   * Set to fold the runtime's `enabled` onto the BASE rather than returning the
   * runtime's whole plan, which is what a circadian light does.
   */
  foldsOntoBase = false;

  planOf(runtime: FakeRuntime, base: Plan | null): Plan {
    this.planOfBases.push(base);
    if (!this.foldsOntoBase) return runtime.plan;
    const onto = base ?? (this.store.get('plan') as Plan | undefined);
    if (!onto) throw new Error('no plan to fold onto');
    return { ...onto, enabled: runtime.plan.enabled };
  }
  planEnabled(plan: Plan): boolean { return plan.enabled; }
  withEnabled(plan: Plan, enabled: boolean): Plan { return { ...plan, enabled }; }
  rawFlowRefs(): unknown { return (this.store.get('plan') as Plan | undefined)?.refs; }
  async prepareApply(_previous: Plan | null, incoming: Plan): Promise<Plan> { return incoming; }
}

function harness() {
  const registry = new FakeRegistry();
  const owner = new FakeOwner(registry);
  const lifecycle = new DeviceLifecycle<Plan, FakeRuntime, Plan>(owner);
  /** The queued verdicts are fire-and-forget; tests need them settled. */
  const drain = () => settle(4);
  return { registry, owner, lifecycle, drain };
}

describe('apply is transactional', () => {
  test('the candidate plan reaches the store only once the runtime is running', async () => {
    const { registry, owner, lifecycle } = harness();
    const gate = deferred();
    registry.gate = gate.promise;

    const applying = lifecycle.apply({ enabled: true, value: 'new' });
    await settle();

    assert.equal(owner.store.get('plan'), undefined, 'nothing may be stored mid-register');

    registry.gate = null;
    gate.resolve();
    await applying;

    assert.equal((owner.store.get('plan') as Plan).value, 'new');
  });

  test('a failed start leaves the previous plan stored and running', async () => {
    const { registry, owner, lifecycle } = harness();
    owner.store.set('plan', { enabled: true, value: 'old' });
    registry.failNext = new Error('start blew up');

    await assert.rejects(lifecycle.apply({ enabled: true, value: 'new' }), /start blew up/);

    assert.equal((owner.store.get('plan') as Plan).value, 'old');
    assert.equal(registry.get('lk-test-1')?.plan.value, 'old', 'the old runtime is back');
  });

  test('a failed start is not dispatchable', async () => {
    const { registry, lifecycle } = harness();
    registry.failNext = new Error('nope');

    await assert.rejects(lifecycle.apply({ enabled: true, value: 'new' }), /nope/);

    assert.equal(registry.get('lk-test-1'), undefined, 'nothing half-built is reachable');
  });

  /**
   * A plan the next restart would quarantine is refused NOW.
   *
   * The only validator in the device layer used to be the one `migrate()` runs
   * at load. The pairing screens gate their own input; `api.ts`'s routes did
   * not — so a body with, say, `fromDaylight: true` on a plan carrying no
   * daylight response was accepted, the runtime started (falling back to the
   * stored brightness), and at the NEXT APP RESTART the same plan was refused
   * and the device went unavailable saying "set this device up again". A save
   * that looks like it worked and breaks the device days later, with nothing to
   * connect the two.
   */
  test('a plan the validator rejects is refused before anything runs', async () => {
    const { registry, owner, lifecycle } = harness();
    await lifecycle.apply({ enabled: true, value: 'good' });

    owner.migrateResult = Object.assign(new Error('brightness must be present'), {
      name: 'ValidationError',
    });

    await assert.rejects(
      lifecycle.apply({ enabled: true, value: 'bad' }),
      /brightness must be present/,
    );

    // `registers.length` is not the measure here: `apply()`'s catch rolls back
    // by registering the PREVIOUS plan again, so it legitimately goes up. What
    // must never have been registered is the bad plan itself.
    assert.equal(
      registry.registers.some(plan => (plan as any).value === 'bad'), false,
      'a plan that cannot be validated was registered anyway',
    );
    assert.equal(
      (owner.store.get('plan') as any)?.value, 'good',
      'and it must not have reached the store',
    );
  });

  test('and the previous plan is still the one running afterwards', async () => {
    // `apply()`'s catch is a full rollback, so a refusal leaves the working
    // configuration in place rather than half-installed.
    const { registry, owner, lifecycle } = harness();
    await lifecycle.apply({ enabled: true, value: 'good' });

    owner.migrateResult = Object.assign(new Error('nope'), { name: 'ValidationError' });
    await assert.rejects(lifecycle.apply({ enabled: true, value: 'bad' }), /nope/);

    assert.equal(owner.available, true, 'a refused save must not take the device down');
    assert.ok(registry.get('lk-test-1'), 'the previous runtime must still be registered');
  });

  test('a failed FIRST save says the device is unconfigured', async () => {
    const { registry, owner, lifecycle } = harness();
    registry.failNext = new Error('nope');

    await assert.rejects(lifecycle.apply({ enabled: true, value: 'new' }), /nope/);

    assert.equal(owner.available, false);
    assert.equal(owner.unavailableText, 'state.noConfiguration');
  });

  test('the apply keeps what reconciliation learned', async () => {
    const { owner, lifecycle } = harness();
    await lifecycle.apply({ enabled: true, value: 'new' });

    // The registry's onPlanChange adds a flow reference during start; the apply
    // must not write the merged candidate back over the top of it.
    assert.deepEqual((owner.store.get('plan') as Plan).refs, [REF]);
  });
});

describe('verdict ordering', () => {
  test('a late state callback cannot flip an unavailable device to available', async () => {
    const { registry, owner, lifecycle, drain } = harness();
    await lifecycle.apply({ enabled: true, value: 'v' });

    // The register emits the stale 'ready' verdict; the apply's own publish of
    // the runtime's settled state comes after it and must win.
    registry.settlesOn = ['needs_repair', { key: 'state.sourceGone' }];
    registry.emitOnRegister = [['ready', undefined]];
    await lifecycle.apply({ enabled: true, value: 'v2' });
    await drain();

    assert.equal(owner.available, false, 'the newest verdict wins');
    assert.equal(owner.unavailableText, 'state.sourceGone');
  });

  test('a verdict arriving after a newer one is dropped', async () => {
    const { registry, owner, lifecycle, drain } = harness();
    await lifecycle.apply({ enabled: true, value: 'v' });

    lifecycle.onRuntimeState('ready', undefined);
    lifecycle.onRuntimeState('needs_repair', { key: 'state.needsRepair' });
    await drain();
    assert.equal(owner.available, false);

    // The reverse order, to show it is order and not severity that decides.
    lifecycle.onRuntimeState('needs_repair', { key: 'state.needsRepair' });
    lifecycle.onRuntimeState('ready', undefined);
    await drain();
    assert.equal(owner.available, true);
    assert.equal(registry.get('lk-test-1')?.stopped, false);
  });

  test('a partial device stays available and says which lights are missing', async () => {
    const { owner, lifecycle, drain } = harness();
    await lifecycle.apply({ enabled: true, value: 'v' });

    lifecycle.onRuntimeState('partial', { key: 'state.someTargets', tokens: { count: 1, total: 3 } });
    await drain();

    assert.equal(owner.available, true);
    assert.ok(owner.logs.some(line => line.includes('Partial: state.someTargets')));
  });
});

describe('the plan a runtime is handed', () => {
  /**
   * The bug: `setEnabled` handed the STORED plan straight to `updatePlan`, while
   * the register path converted it. For a circadian light the two shapes differ —
   * it stores two ends of the day and its runtime reads `plan.points` — so
   * tapping the pause switch threw inside the runtime's own start, left it
   * stopped but still registered, and made `diagnostics()` throw for every
   * curve-driven device on the Homey, taking the settings page and the
   * bug-report export with it.
   *
   * `DeviceRuntime<TRuntimePlan>` is what makes that a compile error now; this is
   * what makes it a test.
   */
  test('pausing converts the plan through planForRuntime', async () => {
    const { registry, owner, lifecycle } = harness();
    await lifecycle.apply({ enabled: true, value: 'v' });
    owner.convertedForRuntime.length = 0;

    await lifecycle.setEnabled(false);

    const runtime = registry.get('lk-test-1')!;
    assert.equal(runtime.plan.expanded, true, 'the runtime was handed a converted plan');
    assert.equal(owner.convertedForRuntime.length, 1);
    assert.equal(owner.convertedForRuntime[0]!.enabled, false, 'and it was the paused one');
  });

  test('resuming converts it too', async () => {
    const { registry, owner, lifecycle } = harness();
    await lifecycle.apply({ enabled: true, value: 'v' });
    await lifecycle.setEnabled(false);
    owner.convertedForRuntime.length = 0;

    await lifecycle.setEnabled(true);

    assert.equal(registry.get('lk-test-1')!.plan.expanded, true);
    assert.equal(owner.convertedForRuntime.length, 1);
    assert.equal(owner.convertedForRuntime[0]!.enabled, true);
  });

  /**
   * The stored plan is what a device type that owns its whole plan persists, and
   * it must NOT be what a device type folding two fields back reads: `apply()`
   * persists after registering, deliberately, so at that moment the store still
   * holds the plan the user has just replaced. A circadian light's repair
   * therefore reported success, took effect on the lights, and wrote the OLD
   * ends back — so the screen showed them again and the next restart restored
   * the old curve.
   */
  test('an apply folds onto the plan it just registered, not the store', async () => {
    const { owner, lifecycle } = harness();
    owner.foldsOntoBase = true;
    await lifecycle.apply({ enabled: true, value: 'first' });

    await lifecycle.apply({ enabled: true, value: 'second' });

    assert.equal((owner.store.get('plan') as Plan).value, 'second');
  });

  test('a state change folds onto the store, which is the current plan there', async () => {
    const { owner, lifecycle, drain } = harness();
    owner.foldsOntoBase = true;
    await lifecycle.apply({ enabled: true, value: 'only' });
    owner.planOfBases.length = 0;

    lifecycle.onRuntimeState('ready', undefined);
    await drain();

    assert.equal(owner.planOfBases.length, 1);
    assert.equal((owner.planOfBases[0] as Plan).value, 'only');
  });
});

describe('awaited persistence', () => {
  test('a persistence failure reports repair rather than a clean save', async () => {
    const { registry, owner, lifecycle, drain } = harness();
    await lifecycle.apply({ enabled: true, value: 'v' });

    owner.failStoreWrite = new Error('store full');
    lifecycle.onRuntimeState('ready', undefined);
    await drain();

    assert.equal(owner.available, false);
    assert.equal(owner.unavailableText, 'state.persistFailed');
    assert.ok(registry.get('lk-test-1'), 'the runtime keeps running');
  });

  /**
   * The persist-failure branch used to run before the staleness check and set
   * `appliedSeq = seq` unconditionally, so it broke the guard in both
   * directions: a superseded verdict took the device unavailable, and
   * `appliedSeq` moved BACKWARDS, after which verdicts newer than the stale one
   * stopped being rejected. Platform §13 names this ordering as one of the two
   * rules this layer exists to own.
   */
  test('a stale verdict that cannot persist does not overwrite a newer one', async () => {
    const { owner, lifecycle, drain } = harness();
    await lifecycle.apply({ enabled: true, value: 'v' });

    // The newer verdict lands first and wins the sequence number race is not the
    // point — the point is that once a HIGHER seq has been applied, a lower one
    // may not take effect, persist failure or not.
    lifecycle.onRuntimeState('ready', undefined);
    await drain();
    assert.equal(owner.available, true);

    /**
     * A verdict newer than the next one issued has already been applied. Set
     * directly rather than raced into place: the sequence number is taken
     * outside the state mutex precisely so that a verdict can be superseded
     * while queued, and reaching for the field states the condition the guard
     * is for without contriving an interleaving to produce it.
     */
    (lifecycle as unknown as { appliedSeq: number }).appliedSeq = 1000;
    owner.failStoreWrite = new Error('store full');
    lifecycle.onRuntimeState('needs_repair', undefined);
    await drain();

    assert.equal(owner.available, true, 'the stale verdict did not take the device down');
    assert.equal(owner.unavailableText, null);
  });

  test('a migrated plan is written before the device is registered', async () => {
    const { registry, owner, lifecycle } = harness();
    owner.store.set('plan', { enabled: true, value: 'old-shape' });
    owner.migrateResult = {
      plan: { enabled: true, value: 'migrated' }, migrated: true, fromVersion: 0,
    };

    await lifecycle.init();

    assert.equal((owner.store.get('plan') as Plan).value, 'migrated');
    assert.equal(registry.registers[0]?.value, 'migrated');
  });

  test('a plan that cannot be migrated does not become defaults', async () => {
    const { registry, owner, lifecycle } = harness();
    owner.store.set('plan', { enabled: true, value: 'corrupt' });
    owner.migrateResult = new Error('unknown schema 99');

    await lifecycle.init();

    assert.equal(registry.registers.length, 0);
    assert.equal(owner.available, false);
    assert.equal(owner.unavailableText, 'state.noConfiguration');
  });

  /**
   * The three quarantine sentences, and why they have to be three.
   *
   * The store is LEFT ALONE in every case — a plan we cannot read must not
   * silently become defaults — so the only thing the user gets is the sentence,
   * and it is the sentence that tells them what to do.
   *
   *   a newer schema        their configuration is fine and a downgrade is the
   *                         whole problem: update the app, touch nothing
   *   a malformed shape     set the device up again
   *   anything else         the owner's own "not configured"
   *
   * The first used to fall to the third. `runMigrationChain` threw a plain
   * `Error` for a newer version, `loadPlan` switched on
   * `name === 'ValidationError'` alone, so the tile told somebody who had
   * merely installed an older build to set their device up again — which would
   * have destroyed the configuration that was intact. `loadPlan`'s own comment
   * promised the distinct text; only the code did not have it.
   */
  test('a plan from a NEWER app version says to update the app', async () => {
    const { registry, owner, lifecycle } = harness();
    owner.store.set('plan', { enabled: true, value: 'from-the-future' });
    owner.migrateResult = new MigrationError(
      'newer',
      'Plan schema version 9 is newer than this app understands (2). Update Lightkeeper.',
    );

    await lifecycle.init();

    assert.equal(registry.registers.length, 0, 'nothing may run on a plan we cannot read');
    assert.equal(owner.available, false);
    assert.equal(
      owner.unavailableText, 'state.configurationFromNewerVersion',
      'a downgrade must not be reported as an unconfigured device',
    );
    assert.deepEqual(
      owner.store.get('plan'), { enabled: true, value: 'from-the-future' },
      'and the store must be untouched, so a later version can still read it',
    );
  });

  test('a MALFORMED plan says to set the device up again', async () => {
    const { owner, lifecycle } = harness();
    owner.store.set('plan', { enabled: true, value: 'nonsense' });
    owner.migrateResult = new MigrationError('malformed', 'Plan schema version is malformed');

    await lifecycle.init();

    assert.equal(owner.unavailableText, 'state.invalidConfiguration');
  });

  test('and a validator refusal says the same thing', async () => {
    const { owner, lifecycle } = harness();
    owner.store.set('plan', { enabled: true, value: 'invalid' });
    const invalid = new Error('brightness must be present when fromDaylight is set');
    invalid.name = 'ValidationError';
    owner.migrateResult = invalid;

    await lifecycle.init();

    assert.equal(owner.unavailableText, 'state.invalidConfiguration');
  });
});

describe('pause, rename and delete', () => {
  test('interleaved pause calls apply in order', async () => {
    const { registry, owner, lifecycle } = harness();
    await lifecycle.apply({ enabled: true, value: 'v' });

    const gate = deferred();
    registry.gate = gate.promise;
    // Both queue behind the same per-device FIFO.
    const first = lifecycle.setEnabled(false);
    const second = lifecycle.setEnabled(true);
    registry.gate = null;
    gate.resolve();
    await Promise.all([first, second]);

    assert.equal((owner.store.get('plan') as Plan).enabled, true, 'the last call wins');
    assert.equal(registry.get('lk-test-1')?.plan.enabled, true);
  });

  test('a paused device keeps the switch when its type allows it', async () => {
    const { owner, lifecycle, drain } = harness();
    owner.availableWhenDisabled = true;
    await lifecycle.apply({ enabled: true, value: 'v' });

    lifecycle.onRuntimeState('disabled', undefined);
    await drain();
    assert.equal(owner.available, true, 'an unavailable device cannot be un-paused');

    owner.availableWhenDisabled = false;
    lifecycle.onRuntimeState('ready', undefined);
    await drain();
    lifecycle.onRuntimeState('disabled', undefined);
    await drain();
    assert.equal(owner.available, false, 'a controller has nothing on its tile');
    assert.equal(owner.unavailableText, 'state.disabled');
  });

  test('a rename reconciles a runtime with Flows and no-ops one without', async () => {
    const { registry, lifecycle } = harness();
    await lifecycle.apply({ enabled: true, value: 'v' });
    await lifecycle.renamed();
    assert.equal(registry.get('lk-test-1')?.reconciles, 1);

    delete (registry.get('lk-test-1') as any).reconcileFlows;
    await lifecycle.renamed();
    assert.equal(registry.get('lk-test-1')?.reconciles, 1, 'no Flows, nothing to reach');
  });

  test('deleting a never-registered device still removes its Flows', async () => {
    const { registry, owner, lifecycle } = harness();
    owner.store.set('plan', { enabled: true, value: 'v', refs: [REF] });
    assert.equal(registry.get('lk-test-1'), undefined);

    await lifecycle.deleted();

    assert.deepEqual(owner.removedFlows, [[REF]]);
  });

  test('a forged Flow reference never reaches the delete', async () => {
    // The attack this guards: a reference whose flowId names a Flow nothing in
    // this app wrote. Deleting on the strength of corrupted data is deleting
    // somebody's Flow. Filtered, not thrown on — throwing would skip the
    // cleanup entirely and leak every OTHER reference's Flow.
    const { owner, lifecycle } = harness();
    owner.store.set('plan', {
      enabled: true,
      value: 'v',
      refs: [
        { flowId: 'victim-flow' },
        { ...REF, managedVersion: 'one' },
        { ...REF, flowId: '' },
        'not-even-an-object',
        REF,
      ] as any,
    });

    await lifecycle.deleted();

    assert.deepEqual(owner.removedFlows, [[REF]], 'only the well-formed one');
  });

  test('a store holding nonsense where references should be deletes nothing', async () => {
    const { owner, lifecycle } = harness();
    owner.store.set('plan', { enabled: true, value: 'v', refs: 'all of them' as any });
    await lifecycle.deleted();
    assert.deepEqual(owner.removedFlows, []);
  });

  test('deleting a running device destroys the runtime and unregisters it', async () => {
    const { registry, owner, lifecycle } = harness();
    await lifecycle.apply({ enabled: true, value: 'v' });
    const runtime = registry.get('lk-test-1')!;

    await lifecycle.deleted();

    assert.equal(runtime.stopped, true);
    assert.equal(registry.get('lk-test-1'), undefined);
    assert.deepEqual(owner.removedFlows, [], 'the runtime owns its own cleanup');
  });

  /**
   * The flow journal is dropped too, on both branches.
   *
   * `flowJournal:<id>` had a `get` and a `set` and no counterpart at all, so
   * every controller and schedule ever paired left a permanent `homey.settings`
   * key holding its full reference list — and the manager's in-memory `journals`
   * map grew beside it for the life of the app. Deleting the device removed the
   * Flows and the runtime and left that behind, keyed on a device id that can
   * never come back.
   */
  test('deleting a running device forgets its flow journal', async () => {
    const { owner, lifecycle } = harness();
    await lifecycle.apply({ enabled: true, value: 'v' });

    await lifecycle.deleted();

    assert.equal(owner.forgotJournal, 1);
  });

  test('deleting a never-registered device forgets its flow journal too', async () => {
    // The branch that matters most: a device whose runtime never started is
    // exactly the one whose journal nothing else would ever touch again.
    const { owner, lifecycle } = harness();
    owner.store.set('plan', { enabled: true, value: 'v', refs: [REF] });

    await lifecycle.deleted();

    assert.equal(owner.forgotJournal, 1);
  });
});

describe('availability mapping and state text', () => {
  test('availability per state per device type', () => {
    const { owner, lifecycle } = harness();

    for (const state of ['ready', 'partial'] as ControllerState[]) {
      assert.equal(lifecycle.availabilityFor(state), true);
    }
    for (const state of ['needs_repair', 'needs_credential'] as ControllerState[]) {
      assert.equal(lifecycle.availabilityFor(state), false);
    }

    owner.availableWhenDisabled = false;
    assert.equal(lifecycle.availabilityFor('disabled'), false);
    owner.availableWhenDisabled = true;
    assert.equal(lifecycle.availabilityFor('disabled'), true);
  });

  test('describe prefers a locale key, then verbatim text, then the fallback', () => {
    const { lifecycle } = harness();
    const describe = (detail: StateDetail | undefined) =>
      lifecycle.describe(detail, 'state.needsRepair');

    assert.equal(describe({ key: 'state.sourceGone' }), 'state.sourceGone');
    assert.equal(describe({ text: '404 Not Found: FlowCardAction' }), '404 Not Found: FlowCardAction');
    assert.equal(describe({ key: 'state.sourceGone', text: 'raw' }), 'state.sourceGone');
    assert.equal(describe(undefined), 'state.needsRepair');
  });
});


describe('the final store write belongs to the apply transaction', () => {
  test('a failed commit restores the previous stored and running configuration', async () => {
    const h = harness();
    h.registry.learnsRefs = false;
    await h.lifecycle.apply({ enabled: true, value: 'old' });
    h.owner.failStoreWrite = new Error('storage failed');
    await assert.rejects(h.lifecycle.apply({ enabled: true, value: 'new' }), /storage failed/);
    assert.equal(h.lifecycle.storedPlan()?.value, 'old');
    assert.equal(h.registry.get('lk-test-1')?.plan.value, 'old');
  });

  test('a first save that cannot commit leaves no runtime or candidate plan', async () => {
    const h = harness();
    h.registry.learnsRefs = false;
    h.owner.failStoreWrite = new Error('storage failed');
    await assert.rejects(h.lifecycle.apply({ enabled: true, value: 'new' }), /storage failed/);
    assert.equal(h.lifecycle.storedPlan(), null);
    assert.equal(h.registry.get('lk-test-1'), undefined);
    assert.equal(h.owner.available, false);
  });

  test('failed rollback leaves the candidate stopped and the device unavailable', async () => {
    const h = harness();
    h.registry.learnsRefs = false;
    await h.lifecycle.apply({ enabled: true, value: 'old' });
    h.owner.setStoreValue = async () => { throw new Error('persistent storage failure'); };
    await assert.rejects(h.lifecycle.apply({ enabled: true, value: 'new' }), /persistent storage failure/);
    assert.equal(h.registry.get('lk-test-1'), undefined);
    assert.equal(h.owner.available, false);
  });

  test('a late callback from the replaced runtime cannot overwrite rollback', async () => {
    const h = harness();
    const callbacks: Array<(plan: Plan) => Promise<void>> = [];
    const register = h.registry.register.bind(h.registry);
    h.registry.register = async (id, plan, state, changed, name) => {
      callbacks.push(changed);
      return register(id, plan, state, changed, name);
    };
    await h.lifecycle.apply({ enabled: true, value: 'old' });
    h.owner.failStoreWrite = new Error('storage failed');
    await assert.rejects(h.lifecycle.apply({ enabled: true, value: 'new' }), /storage failed/);
    await callbacks[1]!({ enabled: true, value: 'late candidate' });
    await callbacks[0]!({ enabled: true, value: 'late incumbent' });
    assert.equal(h.lifecycle.storedPlan()?.value, 'old');
  });
});


test('rollback snapshots storage after an incumbent write already in flight', async () => {
  const h = harness(); h.registry.learnsRefs = false;
  let changed!: (plan: Plan) => Promise<void>;
  const register = h.registry.register.bind(h.registry);
  h.registry.register = async (id, plan, state, callback, name) => {
    changed = callback;
    return register(id, plan, state, callback, name);
  };
  await h.lifecycle.apply({ enabled: true, value: 'old' });
  const gate = deferred();
  const write = h.owner.setStoreValue.bind(h.owner);
  h.owner.setStoreValue = async (key, value) => {
    if ((value as Plan)?.value === 'old with learned refs') await gate.promise;
    if ((value as Plan)?.value === 'new') throw new Error('commit failed');
    return write(key, value);
  };
  const learning = changed({ enabled: true, value: 'old with learned refs' });
  await settle();
  const applying = h.lifecycle.apply({ enabled: true, value: 'new' });
  const failed = assert.rejects(applying, /commit failed/);
  await settle(); gate.resolve();
  await learning; await failed;
  assert.equal(h.lifecycle.storedPlan()?.value, 'old with learned refs');
  assert.equal(h.registry.get('lk-test-1')?.plan.value, 'old with learned refs');
});

/**
 * The capability rows, and the values that land in them.
 *
 * Two things this covers that nothing else can. Homey applies a driver's
 * `capabilities` array when it PAIRS a device and never again (platform §18), so
 * every already-paired device depends on `addCapability` at init — a path with
 * no other test and no way to notice it had broken except a user reporting an
 * empty tile. And a value published by a runtime that has since been replaced
 * describes a plan the device no longer has, which is the same staleness the
 * verdict path carries a sequence number for.
 */
describe('capability rows', () => {
  test('an already-paired device gains the capabilities its type declares', async () => {
    const h = harness();
    h.owner.valueCapabilities = [VALUE_CAPABILITIES.brightness, VALUE_CAPABILITIES.temperature];
    h.owner.store.set('plan', { enabled: true, value: 'v' });

    await h.lifecycle.init();

    assert.deepEqual(h.owner.addedCapabilities, [
      VALUE_CAPABILITIES.brightness,
      VALUE_CAPABILITIES.temperature,
    ]);
    // onoff is the pause switch and was never ours to add or remove.
    assert.deepEqual(h.owner.removedCapabilities, []);
  });

  test('one this type no longer declares is taken off the tile', async () => {
    const h = harness();
    h.owner.capabilities.add(VALUE_CAPABILITIES.colour);
    h.owner.valueCapabilities = [VALUE_CAPABILITIES.brightness];
    h.owner.store.set('plan', { enabled: true, value: 'v' });

    await h.lifecycle.init();

    assert.deepEqual(h.owner.addedCapabilities, [VALUE_CAPABILITIES.brightness]);
    assert.deepEqual(h.owner.removedCapabilities, [VALUE_CAPABILITIES.colour]);
  });

  test('a capability that cannot be added does not stop the device running', async () => {
    const h = harness();
    h.owner.valueCapabilities = [VALUE_CAPABILITIES.brightness];
    h.owner.failAddCapability = new Error('Homey said no');
    h.owner.store.set('plan', { enabled: true, value: 'v' });

    await h.lifecycle.init();

    // The row is missing and the failure is logged — and the runtime is running,
    // which is the device's actual job.
    assert.equal(h.owner.hasCapability(VALUE_CAPABILITIES.brightness), false);
    assert.ok(h.owner.logs.some(line => line.includes('Homey said no')));
    assert.equal(h.registry.get('lk-test-1')?.plan.value, 'v');
    assert.equal(h.owner.unavailableText, null);
  });

  test('a failed add does not cost the capabilities after it their rows', async () => {
    // Each add is in its OWN try/catch. One try around the loop would also keep
    // init alive — the test above cannot tell the two apart — but every
    // capability queued behind the first refusal would silently never be added,
    // on every init, for as long as that one kept failing.
    const h = harness();
    h.owner.valueCapabilities = [VALUE_CAPABILITIES.brightness, VALUE_CAPABILITIES.temperature];
    h.owner.failAddFor.add(VALUE_CAPABILITIES.brightness);
    h.owner.store.set('plan', { enabled: true, value: 'v' });

    await h.lifecycle.init();

    assert.equal(h.owner.hasCapability(VALUE_CAPABILITIES.brightness), false);
    assert.deepEqual(h.owner.addedCapabilities, [VALUE_CAPABILITIES.temperature]);
    assert.equal(h.registry.get('lk-test-1')?.plan.value, 'v');
  });

  test('a capability that cannot be removed does not stop the device running either', async () => {
    // The removal half carries the same promise as the add half: a stale row
    // left on the tile is cosmetic, a device that refused to start over one has
    // stopped driving the lights. And per call, so the next removal still runs.
    const h = harness();
    h.owner.capabilities.add(VALUE_CAPABILITIES.temperature);
    h.owner.capabilities.add(VALUE_CAPABILITIES.colour);
    h.owner.valueCapabilities = [VALUE_CAPABILITIES.brightness];
    h.owner.failRemoveFor.add(VALUE_CAPABILITIES.temperature);
    h.owner.store.set('plan', { enabled: true, value: 'v' });

    await h.lifecycle.init();

    assert.equal(h.owner.hasCapability(VALUE_CAPABILITIES.temperature), true, 'the refused row stays');
    assert.deepEqual(h.owner.removedCapabilities, [VALUE_CAPABILITIES.colour]);
    assert.ok(h.owner.logs.some(line => line.includes(`Homey would not remove ${VALUE_CAPABILITIES.temperature}`)));
    assert.equal(h.registry.get('lk-test-1')?.plan.value, 'v', 'and the runtime is running');
    assert.equal(h.owner.unavailableText, null);
  });

  test('a published value reaches the capability it names', async () => {
    const h = harness();
    h.owner.valueCapabilities = [VALUE_CAPABILITIES.brightness, VALUE_CAPABILITIES.temperature];
    h.owner.store.set('plan', { enabled: true, value: 'v' });
    await h.lifecycle.init();

    h.registry.get('lk-test-1')!.publish({
      [VALUE_CAPABILITIES.brightness]: 0.26,
      [VALUE_CAPABILITIES.temperature]: 0.78,
    });
    await h.drain();

    assert.equal(h.owner.capabilityValues.get(VALUE_CAPABILITIES.brightness), 0.26);
    assert.equal(h.owner.capabilityValues.get(VALUE_CAPABILITIES.temperature), 0.78);
  });

  test('a value for a capability this device does not carry is dropped', async () => {
    const h = harness();
    // One runtime serves two device types; only one of them has a colour.
    h.owner.valueCapabilities = [VALUE_CAPABILITIES.brightness];
    h.owner.store.set('plan', { enabled: true, value: 'v' });
    await h.lifecycle.init();

    h.registry.get('lk-test-1')!.publish({
      [VALUE_CAPABILITIES.brightness]: 0.26,
      [VALUE_CAPABILITIES.colour]: { keys: ['palette.amber'] },
    });
    await h.drain();

    assert.equal(h.owner.capabilityValues.has(VALUE_CAPABILITIES.colour), false);
  });

  test('locale keys are resolved, and a blend names both ends', async () => {
    const h = harness();
    h.owner.valueCapabilities = [VALUE_CAPABILITIES.colour];
    h.owner.store.set('plan', { enabled: true, value: 'v' });
    await h.lifecycle.init();
    const runtime = h.registry.get('lk-test-1')!;

    runtime.publish({ [VALUE_CAPABILITIES.colour]: { keys: ['palette.amber'] } });
    await h.drain();
    assert.equal(h.owner.capabilityValues.get(VALUE_CAPABILITIES.colour), 'palette.amber');

    runtime.publish({ [VALUE_CAPABILITIES.colour]: { keys: ['palette.amber', 'palette.rose'] } });
    await h.drain();
    // FakeOwner.translate echoes the key, so this is the blend key plus tokens.
    assert.equal(h.owner.capabilityValues.get(VALUE_CAPABILITIES.colour), 'curve.colourBlend');
  });

  test('a replaced runtime cannot publish over the device that replaced it', async () => {
    const h = harness();
    h.owner.valueCapabilities = [VALUE_CAPABILITIES.brightness];
    h.owner.store.set('plan', { enabled: true, value: 'old' });
    await h.lifecycle.init();
    const stale = h.registry.get('lk-test-1')!;

    await h.lifecycle.apply({ enabled: true, value: 'new' });
    h.registry.get('lk-test-1')!.publish({ [VALUE_CAPABILITIES.brightness]: 0.5 });
    await h.drain();

    stale.publish({ [VALUE_CAPABILITIES.brightness]: 0.1 });
    await h.drain();

    assert.equal(h.owner.capabilityValues.get(VALUE_CAPABILITIES.brightness), 0.5);
  });
});

/**
 * "How Lightkeeper controls your lights" and the Transition, in the device's
 * Settings.
 *
 * The review screen has owned both since 0.6.5; Settings is a second way in to
 * the SAME stored fields, so what matters is that it writes them exactly as the
 * review would — `writesLights` stored only when false, `preStage` only where
 * the plan has one — and reaches the runtime the way the pause switch does,
 * through `planForRuntime`. And that the plan stays the source of truth: Homey
 * keeps its own copy of every setting, and it is the one that follows.
 */
describe('control mode and Transition in Settings', () => {
  const ENGINE_MODES: readonly ControlMode[] = ['after', 'before', 'none'];

  function engine(plan: Plan) {
    const h = harness();
    h.owner.controlModes = ENGINE_MODES;
    h.owner.store.set('plan', plan);
    return h;
  }

  const setControl = (h: ReturnType<typeof harness>, control: unknown) =>
    h.lifecycle.applySettings({ ...h.owner.settings, control }, ['control']);

  test('the retired picker capability leaves every tile it reached', async () => {
    const withChoice = engine({ enabled: true, value: 'v', preStage: false });
    withChoice.owner.capabilities.add(RETIRED_CONTROL_CAPABILITY);
    await withChoice.lifecycle.init();
    assert.deepEqual(withChoice.owner.removedCapabilities, [RETIRED_CONTROL_CAPABILITY]);
    assert.equal(withChoice.owner.addedCapabilities.includes(RETIRED_CONTROL_CAPABILITY), false);
  });

  test('init shows the stored choice and Transition, and writes nothing already right', async () => {
    const h = engine({ enabled: true, value: 'v', preStage: false, writesLights: false, transition: 'quick' });
    // What a device paired before Settings existed carries: the driver's defaults.
    h.owner.settings = { control: 'after', transition: 'balanced' };
    await h.lifecycle.init();
    assert.deepEqual(h.owner.settings, { control: 'none', transition: 'quick' });

    const again = engine({ enabled: true, value: 'v', preStage: false, transition: 'balanced' });
    again.owner.settings = { control: 'after', transition: 'balanced' };
    await again.lifecycle.init();
    assert.deepEqual(again.owner.settingsWrites, [], 'compared before it is written');
  });

  describe('a schedule\'s "Check that lights came on"', () => {
    function schedule(plan: Plan) {
      const h = harness();
      h.owner.offersConfirmOn = true;
      h.owner.store.set('plan', plan);
      return h;
    }
    const setConfirm = (h: ReturnType<typeof harness>, confirmOn: unknown) =>
      h.lifecycle.applySettings({ ...h.owner.settings, confirmOn }, ['confirmOn']);

    test('init shows what the plan holds, and an old plan reads as off', async () => {
      const old = schedule({ enabled: true, value: 'v' });
      await old.lifecycle.init();
      assert.deepEqual(old.owner.settings, { confirmOn: false });

      const chosen = schedule({ enabled: true, value: 'v', confirmOn: true });
      await chosen.lifecycle.init();
      assert.deepEqual(chosen.owner.settings, { confirmOn: true });
    });

    test('ticking it stores true and restarts the runtime; unticking removes the key', async () => {
      const h = schedule({ enabled: true, value: 'v' });
      await h.lifecycle.init();

      await setConfirm(h, true);
      assert.equal((h.owner.store.get('plan') as Plan).confirmOn, true);
      assert.equal(h.registry.get('lk-test-1')!.plan.confirmOn, true);

      await setConfirm(h, false);
      assert.equal('confirmOn' in (h.owner.store.get('plan') as Plan), false, 'stored only when true');
    });

    test('anything but a boolean is refused, and nothing is stored', async () => {
      const h = schedule({ enabled: true, value: 'v' });
      await h.lifecycle.init();
      const plan = structuredClone(h.owner.store.get('plan'));
      for (const junk of ['true', 1, null]) {
        await assert.rejects(setConfirm(h, junk), /errors\.notAConfirmOn/, String(junk));
      }
      assert.deepEqual(h.owner.store.get('plan'), plan);
    });

    test('a type with no such setting never grows the key', async () => {
      const h = harness();
      h.owner.store.set('plan', { enabled: true, value: 'v' });
      await h.lifecycle.init();
      await setConfirm(h, true);
      assert.equal('confirmOn' in (h.owner.store.get('plan') as Plan), false);
    });
  });

  test('a type with no choice and no Transition has no Settings to write', async () => {
    const h = harness();
    h.owner.store.set('plan', { enabled: true, value: 'v' });
    await h.lifecycle.init();
    assert.deepEqual(h.owner.settingsWrites, []);
  });

  test('choosing a mode stores both flags and restarts the runtime through planForRuntime', async () => {
    const h = engine({ enabled: true, value: 'v', preStage: false, preStageLights: ['lamp-1'] });
    await h.lifecycle.init();

    await setControl(h, 'none');
    const stored = h.owner.store.get('plan') as Plan;
    assert.equal(stored.writesLights, false);
    assert.equal(stored.preStage, false);
    // Kept, so coming back to "before" does not need the test again.
    assert.deepEqual(stored.preStageLights, ['lamp-1']);
    assert.equal(h.registry.get('lk-test-1')!.plan.expanded, true);

    await setControl(h, 'before');
    const back = h.owner.store.get('plan') as Plan;
    // Absent, never `true`: a plan written before the flag existed must round-trip.
    assert.equal('writesLights' in back, false);
    assert.equal(back.preStage, true);
  });

  test('onSettings never writes Settings itself: Homey saves what the user sent', async () => {
    const h = engine({ enabled: true, value: 'v', preStage: false, transition: 'balanced' });
    await h.lifecycle.init();
    const before = h.owner.settingsWrites.length;
    await h.lifecycle.applySettings({ control: 'none', transition: 'gradual' }, ['control', 'transition']);
    assert.equal(h.owner.settingsWrites.length, before);
  });

  test('a Transition moves the plan and restarts the runtime', async () => {
    const h = engine({ enabled: true, value: 'v', preStage: false, transition: 'balanced' });
    await h.lifecycle.init();

    await h.lifecycle.applySettings({ control: 'none', transition: 'quick' }, ['transition']);
    assert.equal((h.owner.store.get('plan') as Plan).transition, 'quick');
    const runtime = h.registry.get('lk-test-1')!;
    assert.equal(runtime.plan.transition, 'quick');
    assert.equal(runtime.plan.expanded, true);
    // Only a key that CHANGED is read: the control above was not in changedKeys.
    assert.equal('writesLights' in (h.owner.store.get('plan') as Plan), false);
  });

  test('a plan with no preStage does not grow one', async () => {
    const h = harness();
    h.owner.controlModes = ['after', 'none'];
    h.owner.store.set('plan', { enabled: true, value: 'v' });
    await h.lifecycle.init();

    await setControl(h, 'none');
    assert.equal('preStage' in (h.owner.store.get('plan') as Plan), false);
  });

  test('a value this type does not offer is refused, and nothing is stored', async () => {
    const h = harness();
    h.owner.controlModes = ['after', 'none'];
    h.owner.store.set('plan', { enabled: true, value: 'v', transition: 'balanced' });
    await h.lifecycle.init();
    const plan = structuredClone(h.owner.store.get('plan'));

    await assert.rejects(setControl(h, 'before'), /errors\.cannotSetBefore/);
    await assert.rejects(setControl(h, 'sometimes'), /errors\.notAControlMode/);
    // One bad key refuses the whole save, including a good one beside it.
    await assert.rejects(
      h.lifecycle.applySettings({ control: 'none', transition: 'jerky' }, ['control', 'transition']),
      /errors\.notATransition/,
    );
    assert.deepEqual(h.owner.store.get('plan'), plan);
  });

  test('a device with no plan refuses the save rather than showing a choice nothing holds', async () => {
    const h = engine({ enabled: true, value: 'v' });
    h.owner.store.delete('plan');
    await h.lifecycle.init();
    await assert.rejects(setControl(h, 'none'), /state\.noConfiguration/);
  });

  test('a QUARANTINED device refuses the save, and its store and registry are left alone', async () => {
    // A quarantined device still has a store, and `storedPlan()` returns it
    // raw: the guard used to pass, overwrite the store `loadPlan` promises to
    // leave alone, and register a runtime on a plan nobody had validated.
    const h = engine({ enabled: true, value: 'from-the-future', preStage: false, transition: 'balanced' });
    h.owner.migrateResult = new MigrationError('newer', 'Plan schema version 9 is newer than this app understands (2).');
    await h.lifecycle.init();
    const stored = structuredClone(h.owner.store.get('plan'));

    await assert.rejects(setControl(h, 'none'), /state\.configurationFromNewerVersion/);
    await assert.rejects(
      h.lifecycle.applySettings({ transition: 'quick' }, ['transition']),
      /state\.configurationFromNewerVersion/,
    );
    assert.deepEqual(h.owner.store.get('plan'), stored);
    assert.equal(h.registry.registers.length, 0);
  });

  test('"before" with no lamp ever tested says so, and a tested one does not', async () => {
    const h = engine({ enabled: true, value: 'v', preStage: false });
    await h.lifecycle.init();
    assert.equal(h.owner.warning, null);

    await setControl(h, 'before');
    assert.equal(h.owner.warning, 'warnings.preStageUntested');

    await setControl(h, 'after');
    assert.equal(h.owner.warning, null);

    const tested = engine({ enabled: true, value: 'v', preStage: true, preStageLights: ['lamp-1'] });
    await tested.lifecycle.init();
    assert.equal(tested.owner.warning, null);
  });

  test('a Repair that changes the choice or the Transition moves Settings', async () => {
    const h = engine({ enabled: true, value: 'v', preStage: false, transition: 'balanced' });
    await h.lifecycle.init();

    await h.lifecycle.apply({ enabled: true, value: 'v', preStage: false, writesLights: false, transition: 'gradual' });
    assert.deepEqual(h.owner.settings, { control: 'none', transition: 'gradual' });
  });
});
