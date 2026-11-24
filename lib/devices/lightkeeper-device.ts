import Homey from 'homey';

import {
  DeviceLifecycle,
  type DeviceOwner,
  type DeviceRegistry,
  type DeviceRuntime,
  type PlanMigration,
} from './device-lifecycle';
import type { ControllerState } from '../profiles/controller-profile';
import type { ControlMode } from '../pairing/control-choice';
import type { Transition } from '../support/interpolate';
import { translatorFor } from '../support/i18n';

/**
 * The `Homey.Device` half of a Lightkeeper virtual device: the SDK entry points,
 * and nothing else.
 *
 * Everything with behaviour lives in `DeviceLifecycle`, which takes its host as
 * an argument. The split is not taste — `require('homey')` resolves only on a
 * Homey, so anything in a class that extends `Homey.Device` cannot be imported
 * by a test at all, and the transaction ordering this phase is about would have
 * been provable on hardware only. This file is thin enough to read instead.
 *
 * A subclass supplies its data (`storeKey`, `missingKey`, migration, registry)
 * and its real differences; the defaults below are the common answers.
 */
export type { DeviceRegistry, DeviceRuntime, PlanMigration } from './device-lifecycle';

export abstract class LightkeeperDevice<
  TPlan,
  // No default on TRuntime: a default here could not reference TRuntimePlan,
  // which is declared after it, and every subclass names its runtime anyway.
  TRuntime extends DeviceRuntime<TRuntimePlan>,
  TRuntimePlan = TPlan,
> extends Homey.Device implements DeviceOwner<TPlan, TRuntime, TRuntimePlan> {

  abstract readonly storeKey: string;
  abstract readonly missingKey: string;
  readonly availableWhenDisabled: boolean = false;
  readonly withPauseSwitch: boolean = false;
  /**
   * Empty here and overridden by the four device types that compute something.
   *
   * A Light Remote is the one that keeps the default: it has no desired state to
   * publish, only the last thing somebody pressed. See `DeviceOwner` for why the
   * list exists at all when `driver.compose.json` already names them.
   */
  readonly valueCapabilities: readonly string[] = [];
  /**
   * Empty here, and overridden by the three engine device types — the only ones
   * with a "How Lightkeeper controls your lights" choice in their Settings.
   */
  readonly controlModes: readonly ControlMode[] = [];

  abstract migrate(raw: unknown): PlanMigration<TPlan>;
  abstract registry(): DeviceRegistry<TPlan, TRuntime>;
  abstract planOf(runtime: TRuntime, base: TPlan | null): TPlan;

  /**
   * Identity, which is right for every device type whose store and runtime agree
   * on a shape — three of the four. A circadian light overrides it; see
   * `DeviceRuntime` for the bug that the absence of this hook shipped.
   *
   * The cast is the price of the default: `TRuntimePlan` defaults to `TPlan`, and
   * a subclass that widens it must override this, which the generic constraint on
   * `TRuntime` is what forces.
   */
  planForRuntime(plan: TPlan): TRuntimePlan { return plan as unknown as TRuntimePlan; }

  planEnabled(_plan: TPlan): boolean { return true; }
  /** Overridden by the three engine types, whose Settings carry a Transition. */
  transitionOf(_plan: TPlan): Transition | null { return null; }
  withTransition(plan: TPlan, _transition: Transition): TPlan { return plan; }
  /** Overridden by a schedule, whose Settings carry "Check that lights came on". */
  confirmOnOf(_plan: TPlan): boolean | null { return null; }
  withConfirmOn(plan: TPlan, _confirmOn: boolean): TPlan { return plan; }
  withEnabled(plan: TPlan, _enabled: boolean): TPlan { return plan; }
  /** Overridden by the two types that own Flows. See DeviceOwner.rawFlowRefs. */
  rawFlowRefs(): unknown { return []; }
  async prepareApply(_previous: TPlan | null, incoming: TPlan): Promise<TPlan> { return incoming; }
  /** Overridden by the controller only. See DeviceOwner.afterApply. */
  async afterApply(_previous: TPlan | null, _committed: TPlan): Promise<void> { /* nothing to finish */ }

  /** Constructed here rather than in a subclass so every type gets it. */
  protected readonly lifecycle = new DeviceLifecycle<TPlan, TRuntime, TRuntimePlan>(this);

  protected get app(): any {
    return this.homey.app;
  }

  get deviceId(): string {
    return this.lifecycle.deviceId;
  }

  // ---- the two SDK spellings lib/ cannot reach on its own -------------------

  /** Plural-aware: a counted StateDetail picks its form here (lib/support/i18n.ts). */
  translate(key: string, tokens?: Record<string, string | number>): string {
    return translatorFor(this.homey)(key, tokens);
  }

  async removeFlows(refs: unknown[]): Promise<number> {
    return this.app.bridge.removeAll(this.deviceId, refs);
  }

  forgetFlowJournal(): void {
    this.app.bridge.forgetOwner(this.deviceId);
  }

  // ---- SDK entry points ----------------------------------------------------

  override async onInit(): Promise<void> {
    if (this.withPauseSwitch) {
      this.registerCapabilityListener('onoff', async (value: boolean) => this.lifecycle.setEnabled(value));
    }
    await this.lifecycle.init();
  }

  /**
   * The gear on the device's page. The three engine drivers declare a control
   * mode and a Transition, a schedule declares "Check that lights came on", and
   * a Light Remote declares nothing — so it never gets here, and would change
   * nothing if it did.
   */
  override async onSettings({ newSettings, changedKeys }: {
    oldSettings: Record<string, unknown>;
    newSettings: Record<string, unknown>;
    changedKeys: string[];
  }): Promise<string | void> {
    await this.lifecycle.applySettings(newSettings, changedKeys);
  }

  /** Called by the pair/repair session when the user saves. */
  async applyPlan(plan: TPlan): Promise<void> {
    return this.lifecycle.apply(plan);
  }

  override async onRenamed(): Promise<void> {
    return this.lifecycle.renamed();
  }

  override async onDeleted(): Promise<void> {
    return this.lifecycle.deleted();
  }

  override async onUninit(): Promise<void> {
    return this.lifecycle.uninit();
  }

  /** Exposed for the diagnostics path, which reports a device's own verdict. */
  availabilityFor(state: ControllerState): boolean {
    return this.lifecycle.availabilityFor(state);
  }
}
