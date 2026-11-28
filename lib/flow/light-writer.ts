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
import type { CatalogDevice, DeviceCatalog } from '../device-catalog';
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
 *
 * **Watching reports alone was not enough, and the same room said so two days
 * later** (28 November 2026). Three gaps, each enough on its own for "it keeps
 * turning them down while I turn them up":
 *
 * - **A Homey group is three lamps, not one.** The room's "Cieling Lamp" is
 *   `homey:virtualdrivergroup:driver` over three Hue spots, and the card both
 *   wrote and WATCHED the group. A spot turned up in the Hue app is a report on
 *   the spot. So a group is expanded into its members here (`expandGroups`),
 *   which also gives each spot its own record — one spot turned up does not
 *   stop the other two following the room.
 * - **The card rewrote every lamp on every run**, values unchanged, and each
 *   write opens the cache's three-second settle window, inside which a report
 *   is the lamp's echo rather than a person. A motion Flow re-firing a few
 *   times a minute held that window open for a large share of the time
 *   somebody was in the room. A lamp already showing everything the card would
 *   send is now left out of the burst (`unchanged`), the way a runtime's no-op
 *   filter does it — per DEVICE, so a lamp needing `light_mode` gets all of its
 *   writes or none.
 * - **One missed report was final.** Every run re-reads the lamps live, and
 *   that read becomes the cache's desired state, so a change that was set aside
 *   once — in a settle window, or as the first report after the card switched
 *   the lamp on, which `POWER_RESTORE_MS` forgives for fifteen seconds and which
 *   is exactly when somebody walking into a dim room reaches for the dimmer —
 *   became the card's new baseline, and the run wrote over it. So each run now
 *   checks first (`noticeMissedChanges`): a lamp that was SEEN holding what the
 *   card sent and now shows something else was moved, unless it moved back to
 *   where it stood before the card wrote, which is a lamp restoring or ignoring
 *   us. The cost of that exception is a person who puts a lamp back exactly
 *   where it started inside the window: the card sets it once more, and their
 *   next change is seen as it happens, because the card is no longer writing.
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

/** The resolver's own cap, applied again once groups are expanded into their lamps. */
const MAX_LIGHTS = 256;

/** Which device the write records are filed under on the settings page. */
const SOURCE = 'flow-card';

export interface FlowWriteResult {
  writes: number;
  skipped: number;
  /** Lamps left alone because somebody changed them by hand. Counted in `skipped` too. */
  held?: number;
  /** Lamps already showing everything the card would send, so not written. Not in `skipped`. */
  unchanged?: number;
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

  /**
   * Per lamp, per capability: the value the lamp was SEEN holding at what the
   * card sent — by a report, or by the live read at the start of a run. Only a
   * landed value is evidence: a lamp that never got there was fading, ignoring
   * us or lost the write, and moving away from somewhere it never was says
   * nothing about a person. Dropped when the card sends a new value, and when
   * the lamp goes off, because what it shows after coming on is the lamp's.
   */
  private readonly landed = new Map<string, Map<Capability, unknown>>();

  /**
   * Per lamp, per capability: what the lamp showed just before the card's last
   * write. A lamp found back HERE restored itself or ignored us (the
   * target-state cache's `ineffectiveWrite` is the same idea), so it is set
   * again rather than left alone.
   */
  private readonly before = new Map<string, Map<Capability, unknown>>();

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
    const devices = await this.expandGroups(resolved.devices);
    if (devices.length === 0) {
      return { writes: 0, skipped: 0, refused: 'none of the chosen lights are there any more' };
    }
    this.resolver.primeCache(devices, this.cache);

    const all = devices.map(device => device.id);
    await Promise.all(all.map(id => this.adapter.refresh(id)));
    // Before anything is planned: the refresh just made the live values the
    // cache's desired state, so this is the last point at which a change that
    // no report delivered can still be told from the card's own last write.
    this.noticeMissedChanges(all);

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

    const { due, unchanged } = this.splitUnchanged(writes);
    this.remember(due);
    if (due.length > 0) {
      this.scheduler.submit(due);
      await this.scheduler.drain();
    }
    // Every target, written or already right: a lamp left out of the burst
    // because it already showed the card's values is as much "set by the card"
    // as one that was written, and has to be watched just the same.
    await this.watch(targets);
    return {
      writes: due.length, skipped,
      ...(held > 0 ? { held } : {}),
      ...(unchanged > 0 ? { unchanged } : {}),
    };
  }

  /**
   * A Homey group, as the lamps in it.
   *
   * The card used to write and watch the group device itself, and a group is
   * not where a person changes a lamp: the Hue app, a dimmer and a member's own
   * tile all report on the MEMBER. Expanded, each member has its own echo, its
   * own record and its own hold. A member that is gone, or one of our own
   * devices, is dropped exactly as the resolver drops them; a group with no
   * member left stays itself, because writing to it is still what was chosen.
   * Duplicates collapse, so a room picked as a zone — which offers the group
   * AND its spots — writes each spot once.
   */
  private async expandGroups(devices: CatalogDevice[]): Promise<CatalogDevice[]> {
    const out = new Map<string, CatalogDevice>();
    for (const device of devices) {
      const members: CatalogDevice[] = [];
      for (const id of device.groupMembers ?? []) {
        const member = await this.deps.catalog.device(id);
        if (member && !this.deps.catalog.isOwnDevice(member)) members.push(member);
      }
      for (const lamp of members.length > 0 ? members : [device]) out.set(lamp.id, lamp);
    }
    if (out.size > MAX_LIGHTS) {
      throw new Error('A Lightkeeper device supports at most 256 lights. Choose a smaller room or individual lights.');
    }
    return [...out.values()];
  }

  /**
   * Did somebody move a lamp the card set, without a report saying so?
   *
   * Runs on the values the refresh has just read. A lamp that is off forgets
   * what it was seen holding — the next thing it shows is its own power-on.
   * For a lamp that is on and not already held: a capability it was SEEN
   * holding at the card's value, now somewhere else, is a person — unless it
   * is back where it stood before the card wrote, which is the lamp. Then
   * whatever still matches what the card sent is noted as landed, for lamps
   * that never echo a write at all.
   */
  private noticeMissedChanges(deviceIds: string[]): void {
    for (const id of deviceIds) {
      if (this.cache.state(id).actualOn !== true) {
        this.forgetLanded(id);
        continue;
      }
      const live = this.cache.reportedValues(id);
      const landed = this.landed.get(id);
      if (landed !== undefined && !this.manual.has(id)) {
        for (const [capability, value] of landed) {
          const now = live[capability as keyof typeof live];
          if (now === undefined || sameReportedValue(capability, value, now)) continue;
          if (sameReportedValue(capability, this.before.get(id)?.get(capability), now)) {
            landed.delete(capability);
            continue;
          }
          this.manual.set(id, { at: this.timers.now(), capability, value: now });
          this.deps.log(
            `${id} was changed by hand (${capability} ${String(now)}, found on the next run); `
            + 'the set_lights card will leave it alone until it is switched off, or for four hours',
          );
          break;
        }
      }
      for (const [capability, sent] of this.lastWritten.get(id) ?? []) {
        const now = live[capability as keyof typeof live];
        if (sameReportedValue(capability, sent, now)) this.noteLanded(id, capability, now);
      }
    }
  }

  /**
   * The planned writes, less every lamp already showing all of them.
   *
   * Decided per DEVICE, never per write (CLAUDE.md): dropping a temperature
   * that already matches while sending the `light_mode` ahead of it, or the
   * reverse, is exactly how a lamp came to sit on the wrong colour. So a lamp
   * is either left out whole or written whole. `light_mode` compares the mode
   * the lamp last reported; a lamp that has never reported one is written.
   *
   * An unchanged lamp is still remembered as set: its values become the
   * card's last-sent ones and are noted as landed, because the live read has
   * just seen it holding them.
   */
  private splitUnchanged(writes: PlannedWrite[]): { due: PlannedWrite[]; unchanged: number } {
    const byDevice = new Map<string, PlannedWrite[]>();
    for (const write of writes) {
      const list = byDevice.get(write.deviceId) ?? [];
      list.push(write);
      byDevice.set(write.deviceId, list);
    }
    const due: PlannedWrite[] = [];
    let unchanged = 0;
    for (const [id, list] of byDevice) {
      const state = this.cache.state(id);
      const live = this.cache.reportedValues(id);
      const already = list.every(write => write.capability === 'light_mode'
        ? state.actualMode !== undefined && state.actualMode === write.value
        : sameReportedValue(write.capability, write.value, live[write.capability as keyof typeof live]));
      if (!already) {
        due.push(...list);
        continue;
      }
      unchanged += 1;
      for (const write of list) {
        if (write.capability === 'light_mode' || write.capability === 'onoff') continue;
        this.sent(id).set(write.capability, write.value);
        this.before.get(id)?.delete(write.capability);
        this.noteLanded(id, write.capability, live[write.capability as keyof typeof live]);
      }
    }
    return { due, unchanged };
  }

  private sent(deviceId: string): Map<Capability, unknown> {
    let byCapability = this.lastWritten.get(deviceId);
    if (byCapability === undefined) {
      byCapability = new Map();
      this.lastWritten.set(deviceId, byCapability);
    }
    return byCapability;
  }

  private noteLanded(deviceId: string, capability: Capability, value: unknown): void {
    if (capability === 'onoff' || capability === 'light_mode' || value === undefined) return;
    let byCapability = this.landed.get(deviceId);
    if (byCapability === undefined) {
      byCapability = new Map();
      this.landed.set(deviceId, byCapability);
    }
    byCapability.set(capability, value);
  }

  private forgetLanded(deviceId: string): void {
    this.landed.delete(deviceId);
    this.before.delete(deviceId);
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
        this.forgetLanded(id);
        return true;
      }
      return false;
    });
  }

  /**
   * The burst about to go out: what the card is sending, and what each lamp
   * showed before it.
   *
   * A NEW value is not landed until the lamp is seen holding it, so whatever
   * it was seen holding before is dropped. A value the lamp already shows is
   * landed by definition and stays so — a lamp is written whole when any one
   * of its values moved (`splitUnchanged`), and forgetting that its `dim` had
   * landed because its colour drifted would reopen, for that write's settle
   * window, exactly the blind spot this file closes.
   */
  private remember(writes: PlannedWrite[]): void {
    for (const write of writes) {
      const id = write.deviceId;
      this.sent(id).set(write.capability, write.value);
      if (write.capability === 'onoff' || write.capability === 'light_mode') continue;
      const showing = this.cache.reportedValues(id)[write.capability];
      if (sameReportedValue(write.capability, write.value, showing)) {
        this.noteLanded(id, write.capability, showing);
        continue;
      }
      this.landed.get(id)?.delete(write.capability);
      let before = this.before.get(id);
      if (before === undefined) {
        before = new Map();
        this.before.set(id, before);
      }
      if (showing === undefined) before.delete(write.capability);
      else before.set(write.capability, showing);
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
      // Off by anybody, or on by somebody else: what the lamp shows next is
      // its own power-on, never a change from what the card was seen setting.
      if (value === false || external) this.forgetLanded(deviceId);
      if (external && this.manual.delete(deviceId)) {
        this.deps.log(`${deviceId} was switched ${value === true ? 'on' : 'off'}; the set_lights card will set it again`);
      }
      return;
    }
    // Landed is noted whatever the cache calls the report: our own echo is the
    // commonest way to learn the lamp got there.
    const sent = this.lastWritten.get(deviceId)?.get(capability);
    const atSent = sent !== undefined && sameReportedValue(capability, sent, value);
    if (atSent) this.noteLanded(deviceId, capability, value);
    if (!external) return;
    if (this.cache.state(deviceId).actualOn !== true) return;
    if (capability === 'dim' && value === 0) return;
    // Set aside, not decided: a report in one of the cache's windows is left
    // for the next run's `noticeMissedChanges`, which sees where the lamp
    // actually stayed.
    if (this.cache.overrideSuppression(deviceId, capability, value)) return;
    if (atSent) return;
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
    this.landed.clear();
    this.before.clear();
    this.manual.clear();
    await cleanupResources([
      () => this.adapter.unsubscribeAll(),
    ], this.deps.log);
  }
}
