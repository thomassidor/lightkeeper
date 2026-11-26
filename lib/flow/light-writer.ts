import { CommandScheduler } from '../outputs/command-scheduler';
import { LightTargetAdapter, type WriteRecord } from '../outputs/light-target-adapter';
import { TargetResolver } from '../outputs/target-resolver';
import {
  OVERRIDE_EXPIRY_MS, TargetStateCache, sameReportedValue,
} from '../outputs/target-state-cache';
import { planIntent, type Capability, type PlannedWrite } from '../outputs/intent-planner';
import { DEFAULT_BEHAVIOR } from '../mapping/mapping-types';
import { cleanupResources } from '../runtime/runtime-resources';
import { messageOf } from '../support/homey-errors';
import { withDefaults, type Timers } from '../support/timers';
import type { HomeyApiService } from '../homey-api-service';
import type { DeviceCatalog } from '../device-catalog';
import type { TargetSpec } from '../outputs/light-intent';
import {
  eligibleTargets, type ManualChoice, type PowerChoice, type SetLightsPlan,
} from './set-lights';

/**
 * The write path behind the `set_lights` Flow card.
 *
 * A card can be pointed at any lights in the house, including lights no
 * Lightkeeper device owns, so it cannot borrow a runtime's resolver or its
 * queue — a runtime's targets are its own plan's, and its cache carries override
 * state this card has no business in. It gets its own, and one of each for the
 * whole app rather than one per invocation: a motion Flow can fire every few
 * seconds, and building a resolver, a cache and a queue each time would throw
 * away the capability metadata that makes the next pass correct.
 *
 * It follows the app's own rule about teardown — nothing survives it. The
 * scheduler is stopped and the adapter released in `destroy()`, which `app.ts`
 * calls from `onUninit` beside the four managers.
 *
 * **It respects a person, as every runtime does — and that is not the
 * runtime's override state borrowed.** It used to hold none at all, on the
 * argument above, and a motion Flow made that untenable: a Hue sensor restates
 * motion every few seconds while somebody is in the room, so whatever they set
 * by hand was put back within seconds, and the household's only way out was
 * disabling the Flow (Activity Room, 26 November 2026). So the writer keeps
 * its OWN record, with the runtimes' rules: after the card sets a lamp it
 * watches it, a change nobody here wrote is a person, and the card leaves that
 * lamp alone until it is switched off or `OVERRIDE_EXPIRY_MS` has passed since
 * the change. Every forgiveness the cache knows — our own echo, a lamp still
 * settling, one ignoring a write, one fading towards it, the first report
 * after power-on — applies unchanged, because the reports go through the same
 * `overrideSuppression()`. The card's `overrule` choice is the deliberate way
 * past it.
 *
 * Two limits, both the right way round. Only a change made AFTER the card has
 * set a lamp is seen, because a lamp the card has never written is not being
 * watched; and the record is in memory, so the first pass after a restart
 * writes as it always did. Both fail towards the card doing what it was asked.
 */
export interface FlowLightWriterDeps {
  api: HomeyApiService;
  catalog: DeviceCatalog;
  log: (...args: unknown[]) => void;
  onWriteResult?: (entry: WriteRecord & { controllerId: string }) => void;
  /** The write queue's and the adapter's clock. Absent means real timers, as the app passes. */
  timers?: Partial<Timers>;
}

/**
 * What a watched lamp is listened to for. `light_mode` is left out on
 * purpose: it has no desired state, so the cache calls every report of it
 * external, and a colour picked by hand moves the hue anyway.
 */
const WATCHED: Capability[] = ['onoff', 'dim', 'light_temperature', 'light_hue', 'light_saturation'];

/** Which device the write records are filed under on the settings page. */
const SOURCE = 'flow-card';

export interface FlowWriteResult {
  writes: number;
  skipped: number;
  /** Lamps left alone because somebody changed them by hand. Counted in `skipped` too. */
  held?: number;
  /** Set when nothing was written, and why. */
  refused?: string;
}

export class FlowLightWriter {
  private readonly timers: Timers;

  private readonly cache = new TargetStateCache(() => this.timers.now());

  private readonly adapter: LightTargetAdapter;

  private readonly resolver: TargetResolver;

  private readonly scheduler: CommandScheduler;

  /**
   * Lamps the card has set and is now watching. Bounded by the lamps in the
   * house the card has ever been pointed at, and dropped in `destroy()`.
   */
  private readonly watched = new Set<string>();

  /** Per lamp, per capability: what the card last sent. The tolerance's anchor. */
  private readonly lastWritten = new Map<string, Map<Capability, unknown>>();

  /** Per lamp: when somebody first changed it by hand. The deadline runs from here. */
  private readonly manual = new Map<string, { at: number; capability: Capability; value: unknown }>();

  constructor(private readonly deps: FlowLightWriterDeps) {
    this.timers = withDefaults(deps.timers);
    this.resolver = new TargetResolver(deps.catalog);
    this.adapter = new LightTargetAdapter(deps.api, this.cache, deps.log, this.timers);
    if (deps.onWriteResult) {
      this.adapter.setWriteSink(entry => deps.onWriteResult?.({ ...entry, controllerId: SOURCE }));
    }
    this.scheduler = new CommandScheduler({
      minWriteIntervalMs: DEFAULT_BEHAVIOR.minWriteIntervalMs,
      setTimeout: this.timers.setTimeout,
      clearTimeout: this.timers.clearTimeout,
      now: this.timers.now,
      onError: (deviceId, capability, error) =>
        deps.log(`Flow card write failed on ${deviceId}/${capability}:`, messageOf(error)),
    }, (deviceId, capability, value, options) =>
      this.adapter.write(deviceId, capability, value, options ?? {}));
  }

  /**
   * Run one pass: resolve the lights, refresh what they are, plan, write.
   *
   * The refresh is not optional and it is not an optimisation. The catalog is
   * cached and only invalidates on Homey events (platform §15), so a lamp
   * switched off by hand a minute ago can still read as on — and "only lights
   * already on" would then write to it, which is the one thing this card
   * promises not to do. `ScheduleRuntime.apply()` refreshes first for exactly
   * the same reason.
   *
   * The whole pass is awaited to the queue's drain, because a Flow card's own
   * result is what tells the user whether the card did anything.
   */
  async apply(
    spec: TargetSpec,
    plan: SetLightsPlan,
    power: PowerChoice,
    manual: ManualChoice = 'respect',
  ): Promise<FlowWriteResult> {
    if (plan.refused) return { writes: 0, skipped: 0, refused: plan.refused };

    const resolved = await this.resolver.resolve(spec);
    if (resolved.devices.length === 0) {
      return { writes: 0, skipped: 0, refused: 'none of the chosen lights are there any more' };
    }
    this.resolver.primeCache(resolved.devices, this.cache);

    const all = resolved.devices.map(device => device.id);
    await Promise.all(all.map(id => this.adapter.refresh(id)));

    const eligible = eligibleTargets(all, power, id => this.cache.state(id).actualOn === true);
    if (eligible.length === 0) {
      return { writes: 0, skipped: all.length, refused: 'none of the chosen lights are on' };
    }

    const targets = this.withoutManual(eligible, manual);
    const held = eligible.length - targets.length;
    if (targets.length === 0) {
      return {
        writes: 0, skipped: all.length, held,
        refused: 'every chosen light that is on was changed by hand, and is left alone',
      };
    }

    /**
     * One submit for every intent together, not one per intent.
     *
     * That is what makes this a single ordered burst: `WRITE_ORDER` inside the
     * queue is what puts `light_mode` ahead of the hue it enables and `onoff`
     * ahead of the level, and it can only order writes it is given at once.
     * Submitting per intent would reproduce, inside one card, the very stepping
     * that three built-in cards do.
     */
    const writes: PlannedWrite[] = [];
    let skipped = all.length - targets.length;
    for (const intent of plan.intents) {
      const planned = planIntent(intent, targets, this.cache, DEFAULT_BEHAVIOR);
      writes.push(...planned.writes);
      skipped += planned.skipped.length;
    }

    if (writes.length === 0) {
      return { writes: 0, skipped, held, refused: 'none of these lights can be set that way' };
    }

    this.remember(writes);
    this.scheduler.submit(writes);
    await this.scheduler.drain();
    await this.watch(targets);
    return { writes: writes.length, skipped, ...(held > 0 ? { held } : {}) };
  }

  /**
   * The targets this pass may write, after the manual-change rule.
   *
   * Expiry is lazy, read at the one point that asks, exactly as the runtimes'
   * `expireOverrides()` is: there is no timer to forget on teardown. A lamp
   * that is OFF carries no record whatever the choice — either edge of `onoff`
   * ends an override, and a record on a lamp that is off protects nothing — so
   * "switch them on" still lights a room somebody dimmed and then left.
   * `overrule` ends the record rather than stepping over it: the Flow has just
   * put the lamp where it wanted it, and a later sensor-driven card should take
   * it from there.
   */
  private withoutManual(targets: string[], manual: ManualChoice): string[] {
    const now = this.timers.now();
    return targets.filter(id => {
      const record = this.manual.get(id);
      if (record === undefined) return true;
      if (manual === 'overrule' || now - record.at >= OVERRIDE_EXPIRY_MS
        || this.cache.state(id).actualOn !== true) {
        this.manual.delete(id);
        this.lastWritten.delete(id);
        return true;
      }
      return false;
    });
  }

  private remember(writes: PlannedWrite[]): void {
    for (const write of writes) {
      let byCapability = this.lastWritten.get(write.deviceId);
      if (byCapability === undefined) {
        byCapability = new Map();
        this.lastWritten.set(write.deviceId, byCapability);
      }
      byCapability.set(write.capability, write.value);
    }
  }

  /**
   * Start watching lamps the card has just set, once each.
   *
   * After the burst rather than before it, deliberately. The echo of our own
   * write is recognised by the cache whenever it lands (desired state already
   * holds it), so subscribing first buys nothing, and it would put a live read
   * per lamp in front of the first write — on the switch-on a motion Flow
   * exists for, where every hundred milliseconds shows.
   */
  private async watch(deviceIds: string[]): Promise<void> {
    const fresh = deviceIds.filter(id => !this.watched.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) this.watched.add(id);
    try {
      await this.adapter.subscribeMany(fresh, WATCHED, (deviceId, capability, value, external) =>
        this.onReport(deviceId, capability, value, external));
    } catch (error) {
      // The lamps were set, which is what the card reports. Watching is asked
      // again on the next pass: a re-subscribe replaces rather than stacks.
      for (const id of fresh) this.watched.delete(id);
      this.deps.log('set_lights could not watch the lamps it set:', messageOf(error));
    }
  }

  /**
   * One report from a watched lamp: is it a person?
   *
   * The same questions, in the same order, as the runtimes' `onTargetChange`:
   * either edge of `onoff` ends the record; a report on a lamp that is off, or a
   * `dim` of 0, is the lamp going out and never a person; and everything the
   * cache forgives (`overrideSuppression`, asked ONCE per report — it counts)
   * is forgiven here. What is left is compared with what the card last sent,
   * within `OVERRIDE_TOLERANCE`, because a bridge is entitled to round. An axis
   * the card did not write has no anchor, and any change the cache calls
   * external is a person: somebody picking a colour in the vendor app moves
   * the hue on a lamp the card only ever gave a white.
   */
  private onReport(deviceId: string, capability: Capability, value: unknown, external: boolean): void {
    if (capability === 'onoff') {
      if (external && this.manual.delete(deviceId)) {
        this.deps.log(`${deviceId} was switched ${value === true ? 'on' : 'off'}; the set_lights card will set it again`);
      }
      return;
    }
    if (!external) return;
    if (this.cache.state(deviceId).actualOn !== true) return;
    if (capability === 'dim' && value === 0) return;
    if (this.cache.overrideSuppression(deviceId, capability, value)) return;
    const sent = this.lastWritten.get(deviceId)?.get(capability);
    if (sent !== undefined && sameReportedValue(capability, sent, value)) return;
    if (this.manual.has(deviceId)) return;
    this.manual.set(deviceId, { at: this.timers.now(), capability, value });
    this.deps.log(
      `${deviceId} was changed by hand (${capability} ${String(value)}); the set_lights card will leave it `
      + 'alone until it is switched off, or for four hours',
    );
  }

  /** Lamps the card is currently leaving alone. For a test, and for the log. */
  heldLamps(): string[] {
    const now = this.timers.now();
    return [...this.manual].filter(([, record]) => now - record.at < OVERRIDE_EXPIRY_MS).map(([id]) => id);
  }

  async destroy(): Promise<void> {
    this.scheduler.stop();
    this.adapter.suspend();
    this.watched.clear();
    this.lastWritten.clear();
    this.manual.clear();
    await cleanupResources([
      () => this.adapter.unsubscribeAll(),
    ], this.deps.log);
  }
}
