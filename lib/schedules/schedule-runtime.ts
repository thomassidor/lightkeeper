import { acceptedTargets } from '../outputs/test-outcome';
import { RuntimeLifetime, cleanupResources, startRuntime } from '../runtime/runtime-resources';
import type { HomeyApiService } from '../homey-api-service';
import { classifyReconcileError } from '../runtime/reconcile-failure';
import type { CredentialStatus } from '../credential-service';
import type { DeviceCatalog } from '../device-catalog';
import type { FlowBridgeManager } from '../bridge/flow-bridge-manager';
import { CommandScheduler } from '../outputs/command-scheduler';
import { LightTargetAdapter, type WriteRecord } from '../outputs/light-target-adapter';
import { TargetResolver } from '../outputs/target-resolver';
import { TargetStateCache } from '../outputs/target-state-cache';
import { planIntent, type PlannedWrite } from '../outputs/intent-planner';
import { paletteColor } from '../circadian/palette';
import { DEFAULT_BEHAVIOR } from '../mapping/mapping-types';
import type { ControllerState, StateDetail } from '../profiles/controller-profile';
import { assessTargets } from '../runtime/target-health';
import {
  diffTargets, releaseTarget, resolveSnapshot, type TargetSnapshot,
} from '../outputs/target-snapshot';
import { describeClock, localNowResolved, type LocalClock } from '../time/local-clock';
import { bindingsForPlan, eventKeyFor, parseEventKey } from './schedule-bindings';
import {
  activeEntries, activeWindowStartDay, boundaryDayMatches,
  boundaryClockMatches, offMinuteOf,
} from './schedule-window';
import type { TimeCardDiscovery } from './time-card-discovery';
import { fireAndForget } from '../support/async';
import { sameManagedFlows } from '../support/same';
import { BoundedLog } from '../support/bounded-log';
import {
  formatMinutes,
  type ScheduleBoundary,
  type ScheduleEntry,
  type SchedulePlan,
} from './schedule-types';
import { messageOf } from '../support/homey-errors';
import { withDefaults, type Timers } from '../support/timers';
import { VisibleState } from '../runtime/visible-state';
import { ValueBoard, VALUE_CAPABILITIES, type PublishedValues } from '../runtime/published-values';

/**
 * One light schedule, live.
 *
 * There is deliberately NO timer in here. The generated Flows are the clock: the
 * Homey's own Flow engine fires them, which means DST, clock changes, restarts
 * and re-arming are all its problem rather than ours, and a schedule is
 * inspectable in the Flow list like everything else this app builds. What the
 * runtime owns is the half a Flow cannot express — whether today is one of this
 * schedule's days, whether it is paused, and what "on" means for lights that may
 * not all support dimming.
 *
 * Everything reached from here is shared with the remote controller: the same
 * target resolver, capability cache, write planner and write queue.
 */

export interface ScheduleRuntimeDeps {
  /** @see WriteRecord — one app-wide log of every write by ANY runtime. */
  onWriteResult?: (entry: WriteRecord) => void;
  api: HomeyApiService;
  catalog: DeviceCatalog;
  bridge: FlowBridgeManager;
  /** Memoised by the manager: one enumeration per app run, not per schedule. */
  timeCard: () => Promise<TimeCardDiscovery>;
  /** The Homey's IANA timezone, or undefined to fall back to process-local. */
  timezone: () => string | undefined;
  /** The device's name, which appears in the generated Flows' titles. */
  displayName: () => string;
  now?: () => number;
  /**
   * Timers for the write queue's rate limit and the implied-on check, beside
   * `now` above (which wins over `timers.now` when both are given, so every
   * existing caller keeps its clock). Absent means real timers, which is what
   * the app passes. Without this a test that faked the clock still had the
   * queue's 200 ms wait on the real one, and could neither see a rate-limited
   * write nor prove stop() left nothing armed.
   */
  timers?: Partial<Timers>;
  log: (...args: unknown[]) => void;
  onStateChange: (state: ControllerState, detail?: StateDetail) => void;
  /**
   * Separate from onStateChange for the same reason the controller keeps them
   * apart: reconciliation can learn new managed-flow references while the state
   * never changes, and unpersisted references leak Flows on every restart.
   */
  onPlanChange: (plan: SchedulePlan) => Promise<void>;
}

export interface ScheduleAction {
  at: number;
  entryId: string;
  boundary: ScheduleBoundary;
  writes: number;
  skipped: number;
  note?: string;
}

/**
 * "Check that lights came on" (`SchedulePlan.confirmOn`): when, after an on
 * boundary, each look is taken — measured from the BOUNDARY, as the Settings
 * hint says, not from the previous look.
 *
 * Why this exists at all: an on boundary is one batch, submitted and forgotten.
 * A write that fails — a garden lamp at the edge of Zigbee range, a bulb that
 * was briefly offline at 20:00 — was logged and nothing more, and a failed
 * `dim` standing in for `onoff` never reaches the adapter's implied-on check,
 * which runs on SUCCESS only. Nothing tried again until tomorrow.
 *
 * Each look refreshes the lamps still owed, resends the window's own on-plan to
 * every one still off, and a final look `CONFIRM_DELAYS_MS[0]` after the last
 * resend gives the verdict. So three resends at most, and the whole thing is
 * over inside three and a half minutes — long enough to outlast a bridge
 * reconnecting, short enough that it is still plainly "the schedule" doing it.
 *
 * Twenty seconds first, not one and a half like the implied-on check: that one
 * asks whether a write we know LANDED did what it implied, this one waits out
 * a write that may still be queued behind a dozen others on a slow mesh.
 */
export const CONFIRM_DELAYS_MS: readonly number[] = [20_000, 60_000, 180_000];

/** What the last confirmation found. On diagnostics, and the reason for a `partial`. */
export interface ScheduleConfirmation {
  at: number;
  entryId: string;
  /** Resends sent so far — 0 when every lamp was on at the first look. */
  resends: number;
  /** The lamps still owed when it ended (or now, while running). */
  missing: string[];
  outcome: 'running' | 'all_on' | 'gave_up' | 'cancelled';
  reason?: string;
}

/**
 * What `diagnostics()` returns. See ControllerDiagnostics for why it is typed.
 *
 * Carries no key material — the export is meant to be attached to a bug report —
 * and deliberately DOES carry device and zone names: a schedule quietly pointed
 * at the wrong room looks identical to a broken one.
 */
export interface ScheduleDiagnostics {
  controllerId: string;
  kind: 'schedule';
  name: string;
  state: ControllerState;
  enabled: boolean;
  /** The Homey's own clock, echoed back. "It fired an hour late" is usually this. */
  timezone: string;
  /**
   * Whether that zone was actually USED. A named zone the ICU build cannot
   * resolve falls back silently, and this device type refuses to fire on a clock
   * it does not trust — so the flag is the first thing to read.
   */
  timezoneResolved: boolean;
  localTime: string;
  /** Which days the whole schedule runs on — one set, not one per window. */
  days: readonly number[] | 'every day';
  entries: Array<{
    id: string;
    on: string;
    off: string;
    brightness?: number;
    /**
     * Absent when the window only switches the lights on.
     */
    temperature?: number;
    active: boolean;
    /**
     * How the window's end was actually SET, not only where it lands.
     *
     * `off` is computed, so "until 22:00" and "for two hours from 20:00" render
     * identically — and they are not the same thing to the person who typed one
     * of them. A bug report about a window ending at the wrong time reads very
     * differently depending on which it was.
     *
     * It is also what makes the plan round-trippable: anything that reads a
     * schedule and writes it back — `scripts/verify-hardware.mjs schedule` puts
     * a household's real windows back after retiming them — would otherwise
     * have to guess, and would quietly rewrite every duration as a time.
     */
    end: ScheduleEntry['end'];
  }>;
  targetIds: string[];
  targetNames: string[];
  managedFlows: SchedulePlan['managedFlows'];
  lastAction: ScheduleAction | null;
  lastRejection: { at: number; eventKey: string; reason: string } | null;
  /**
   * Catch-ups this runtime declined, and why. Catch-up is the one path that
   * switches lights on without a Flow having fired, so its refusals are what a
   * "why did nothing happen at 22:01" report needs.
   */
  catchUpRefusals: readonly { at: number; entryId: string; reason: string }[];
  unsupported: Array<{ bindingKey: string; reason: string }>;
  /**
   * Generated Flows this device wanted removed and could not remove, from the
   * last reconcile — so they are still live and still firing.
   *
   * Empty on a healthy device. Non-empty is the ONLY place this is visible from
   * outside the app log: `SyncResult.staleReplacements` says callers must
   * surface it rather than proceed as though the pass were clean, and both
   * runtimes only logged it — so a bug-report export could not show a schedule
   * that had started firing at two times. Same reasoning as `unsupported`
   * directly above.
   */
  staleReplacements: string[];
  /**
   * The last "Check that lights came on" run, or null when the option is off or
   * no on boundary has fired since start. `gave_up` with names in `missing` is
   * the whole answer to "why did the garden stay dark".
   */
  confirmOn: { enabled: boolean; last: ScheduleConfirmation | null };
  /** See ControllerDiagnostics.stateRevision. */
  stateRevision: number;
  recentFailures: readonly unknown[];
  recentWrites: readonly WriteRecord[];
  schedulerReady: boolean;
  credential: CredentialStatus;
}

export class ScheduleRuntime {
  private readonly lifetime = new RuntimeLifetime();
  private readonly timers: Timers;
  private readonly cache = new TargetStateCache(() => this.timers.now());
  private readonly adapter: LightTargetAdapter;
  private readonly resolver: TargetResolver;
  private scheduler: CommandScheduler | null = null;
  private targetIds: string[] = [];
  private targetNames: string[] = [];
  private readonly visible: VisibleState;
  private lastAction: ScheduleAction | null = null;
  private lastRejection: { at: number; eventKey: string; reason: string } | null = null;
  /**
   * Whether the last reconciliation left the Flows in a state worth trusting.
   *
   * assessHealth() only knows about targets, so without this it cheerfully
   * reported 'ready' straight over the top of a "no time trigger card on this
   * Homey" or a dead-key verdict that reconciliation had just set — the schedule
   * looked healthy and never fired. Same reasoning as the controller runtime's
   * refusal to let a health check declare a failed runtime ready.
   */
  private flowsHealthy = true;
  /**
   * Catch-ups this runtime declined, and why.
   *
   * Catch-up is the one path that switches lights ON without a Flow having
   * fired, so its refusals are the ones a "why did nothing happen at 22:01"
   * report needs — and a refusal that is only logged is invisible from the
   * settings page. Ten is plenty: they arrive at start and on resume, not
   * continuously.
   */
  private readonly catchUpRefusals = new BoundedLog<{ at: number; entryId: string; reason: string }>(10);

  /**
   * The one confirmation in flight, or null. One per runtime rather than one
   * per window: any later boundary replaces it (see `apply`), because the room
   * should be showing the newer instruction and the older one's resends would
   * fight it.
   */
  private confirming: {
    record: ScheduleConfirmation;
    entry: ScheduleEntry;
    boundaryAt: number;
    /** Lamps not yet SEEN on. A lamp seen on once leaves and is never resent. */
    owed: Set<string>;
    look: number;
    timer: unknown;
  } | null = null;
  private lastConfirmation: ScheduleConfirmation | null = null;
  /**
   * Lamps the last confirmation gave up on. Non-empty keeps the tile `partial`
   * — through `assessHealth`, which would otherwise report `ready` over it at
   * the next catalogue change — until the next accepted boundary.
   */
  private missedOn: string[] = [];

  constructor(
    readonly controllerId: string,
    private plan: SchedulePlan,
    private readonly deps: ScheduleRuntimeDeps,
  ) {
    // Constructor BODY, like `timers` below: a field initialiser runs before
    // the parameter property `deps` is assigned.
    this.visible = new VisibleState((state, detail) => deps.onStateChange(state, detail));
    this.timers = withDefaults({ ...deps.timers, ...(deps.now !== undefined ? { now: deps.now } : {}) });
    this.adapter = new LightTargetAdapter(deps.api, this.cache, deps.log, this.timers);
    if (deps.onWriteResult) this.adapter.setWriteSink(entry => deps.onWriteResult?.({ ...entry, controllerId: this.controllerId }));
    this.resolver = new TargetResolver(deps.catalog);
  }

  get currentState(): ControllerState { return this.visible.current; }
  /** The reason for that state, so the device layer can report it verbatim. */
  get currentDetail(): StateDetail | undefined { return this.visible.currentDetail; }
  get currentPlan(): SchedulePlan { return this.plan; }

  /** What the running window asks for, for the capability rows (platform §18). */
  private readonly values = new ValueBoard();

  watchValues(onValues: (values: PublishedValues) => void): void {
    this.values.watch(onValues);
  }

  /**
   * What this runtime has published, for the Flow cards that compose it.
   *
   * The BOARD rather than a fresh computation, deliberately: the `set_lights`
   * card and a hand-built Flow using the same device's tag must not be able to
   * disagree about what "now" means, and the board is what the tag holds.
   */
  publishedValues(): PublishedValues {
    return this.values.current;
  }

  /** The device's own name, for the Flow cards' pickers. */
  get deviceName(): string {
    return this.deps.displayName();
  }

  /**
   * Publish the values of the window that is running right now.
   *
   * Computed from the clock rather than from `lastAction`, and those are not the
   * same thing: an overlapping pair leaves the latest-STARTED window showing,
   * which is what `activeEntries` sorts for and what both catch-up and the
   * surviving-window rule already pick. Reading the last thing written would
   * report the window that fired most recently instead, which after an off
   * boundary is the one that just stopped.
   *
   * Both are null between windows, and both are null while the timezone is
   * unresolved — a schedule is blocked outright in that case (see `clock`), so
   * claiming a value would be claiming one it is refusing to act on.
   *
   * This device type has no tick, so the call sites are the three moments the
   * answer can change: start, a boundary Flow firing, and a plan change through
   * `updatePlan` — which restarts. A boundary the app was down for is missed
   * here exactly as it is missed everywhere else, and for the same reason.
   */
  private publishValues(): void {
    const { clock, resolved } = this.clock();
    const entry = resolved
      ? activeEntries(this.plan.entries, this.plan.days, clock)[0]?.entry
      : undefined;

    const colour = entry?.color !== undefined ? paletteColor(entry.color) : undefined;

    this.values.set({
      [VALUE_CAPABILITIES.brightness]: entry?.brightness ?? null,
      [VALUE_CAPABILITIES.temperature]: entry?.temperature ?? null,
      // A locale KEY, not a word: `lib/` has no access to `homey.__`, and the
      // device layer resolves it on the way to the capability row and the Flow
      // tag Homey makes of it (platform §18). Shaped as the curve runtime's
      // because both answer the same question about the same palette.
      [VALUE_CAPABILITIES.colour]: colour ? { keys: [colour.labelKey] } : null,
    });
  }

  private now(): number {
    return this.timers.now();
  }

  /**
   * The Homey's wall clock, and whether it really is the Homey's.
   *
   * A schedule's generated Flows fire on the Homey's clock. Validating their day
   * against a DIFFERENT clock is only harmless in the middle of the day: around
   * midnight the two disagree about which day it is, and the refusal that
   * follows means a window that simply never happens. So an unresolved timezone
   * blocks this device type, while a circadian light degrades on the same
   * fallback quite happily (platform §12).
   */
  private clock(): { clock: LocalClock; resolved: boolean } {
    return localNowResolved(this.deps.timezone(), this.now());
  }

  async start(): Promise<void> {
    return this.lifetime.start(async current => {
      this.adapter.resume();
      await this.buildRuntime(current);
      if (!current()) return;
      // Reconciled even while paused: pausing is "do not act", not "throw the
      // Flows away". Deleting and recreating two Flows per schedule on every pause
      // would churn the user's Flow list and lose any folder they moved them to.
      await this.reconcileFlows();
      if (!current()) return;
      await this.assessHealth();
      if (!current()) return;
      await this.catchUp();
      if (!current()) return;
      this.publishValues();
    });
  }

  /** Targets, capability cache and write queue. No flows, for the Test control. */
  async startWithoutFlows(): Promise<void> {
    return this.lifetime.start(async current => {
      this.adapter.resume();
      await this.buildRuntime(current);
      if (!current()) return;
    });
  }

  private async buildRuntime(current: () => boolean): Promise<void> {
    /**
     * `resolveSnapshot`, and the snapshot is RECORDED here.
     *
     * It used to be written only by `refreshTargets()`, which meant the field
     * did not mean what its own doc says. Two consequences: the first catalogue
     * change of a runtime's life diffed against `null`, so `removed` was empty
     * and a light that had just left the plan kept its capability subscription
     * and its cache state — the acceptance bar for that work is that switching
     * such a light on produces ZERO writes. And after `stop()`/`start()` the
     * field described the PREVIOUS plan's targets.
     */
    if (!current()) return;
    const resolved = await resolveSnapshot(this.resolver, this.plan.target);
    if (!current()) return;
    this.snapshot = resolved;
    this.targetIds = resolved.ids;
    this.targetNames = resolved.names;
    this.resolver.primeCache(resolved.devices, this.cache);

    this.scheduler = new CommandScheduler({
      minWriteIntervalMs: DEFAULT_BEHAVIOR.minWriteIntervalMs,
      setTimeout: this.timers.setTimeout,
      clearTimeout: this.timers.clearTimeout,
      now: this.timers.now,
      onError: (deviceId, capability, error) =>
        this.deps.log(`Write failed on ${deviceId}/${capability}:`, messageOf(error)),
    }, (deviceId, capability, value, options) =>
      this.adapter.write(deviceId, capability, value, {
        ...options,
        eligible: () => current() && this.targetIds.includes(deviceId)
          && (options?.eligible?.() ?? true),
      }));
  }

  /**
   * Two generated Flows per schedule, reconciled through exactly the same path a
   * remote's Flows take.
   *
   * The fingerprint is the time card's own identity: if a firmware update moves
   * the card, every schedule Flow is rebuilt against the new one instead of
   * silently pointing at a card that no longer exists.
   */
  async reconcileFlows(): Promise<void> {
    // Single-flighted per device through the bridge — see the controller
    // runtime for the boot storm this converges.
    return this.deps.bridge.reconcile(this.controllerId, () => this.reconcileFlowsNow());
  }

  private async reconcileFlowsNow(): Promise<void> {
    // Nothing scheduled AND nothing stored — see controller-runtime for why
    // the second half of that is not optional. A schedule emptied of every
    // window otherwise kept its Flows, and went on switching the lights at
    // times no screen in the app showed any more.
    if (this.plan.entries.length === 0 && this.plan.managedFlows.length === 0) return;

    try {
      this.flowsHealthy = true;

      const { card, candidates } = await this.deps.timeCard();
      if (!card) {
        this.flowsHealthy = false;
        this.deps.log(
          'No usable time trigger card on this Homey. Candidates seen:',
          candidates.map(c => `${c.id} (${c.args})`).join(' | ') || 'none',
        );
        this.setState('needs_repair', { key: 'state.noTimeCard' });
        return;
      }

      const result = await this.deps.bridge.sync({
        controllerId: this.controllerId,
        sourceName: this.deps.displayName(),
        deviceName: this.deps.displayName(),
        fingerprint: `time:${card.id}:${card.argument}`,
        mapped: bindingsForPlan(this.plan.entries, this.plan.days, card),
        existing: this.plan.managedFlows,
      });

      const changed = !sameManagedFlows(this.plan.managedFlows, result.references);
      this.plan = { ...this.plan, managedFlows: result.references };
      // Persisting unconditionally emits device.update, which invalidates the
      // catalog, which lands back in onCatalogChange — the loop the controller
      // runtime documents at the same spot.
      //
      // AWAITED: references that never reached the store describe Flows nothing
      // will find after a restart, and this device's Flows are the only thing
      // that makes it fire at all. `flowsHealthy` false is what stops
      // assessHealth() reporting 'ready' over the top of it.
      let persistFailed = false;
      if (changed) {
        try {
          await this.deps.onPlanChange(this.plan);
        } catch (error) {
          persistFailed = true;
          this.flowsHealthy = false;
          this.deps.log('Could not persist managed Flow references:', messageOf(error));
        }
      }

      if (result.userEdited.length > 0) {
        this.flowsHealthy = false;
        this.setState('needs_repair', { key: 'state.flowEdited' });
      }

      // A boundary the compiler declined. Vanishingly unlikely for a schedule
      // — its bindings are fixed and carry no range — but "unlikely" is not
      // "impossible", and a window silently not firing is the same failure it
      // is for a controller. `flowsHealthy` false is what stops assessHealth()
      // from reporting 'ready' straight over the top of it.
      if (result.unsupported.length > 0) {
        this.unsupported = result.unsupported;
        this.flowsHealthy = false;
        this.setState('needs_repair', {
          key: 'state.unsupportedMapping',
          tokens: { controls: result.unsupported.map(u => u.bindingKey).join(', ') },
        });
      } else {
        this.unsupported = [];
      }

      this.deps.log(
        `Schedule flows reconciled: ${result.created} created, ${result.reused} reused, `
        + `${result.deleted} deleted`,
      );
      // Carried as state, not only logged — see ScheduleDiagnostics. A schedule
      // firing at two times is the sharpest form of "nothing on any screen
      // admits to it", and the log was the only place it appeared.
      this.staleFlows = result.staleReplacements;
      if (result.staleReplacements.length > 0) {
        // Both the new boundary flow and the one it replaced are live, so this
        // schedule now fires at two times. See the controller runtime.
        this.deps.log(
          `${result.staleReplacements.length} superseded flow(s) could not be deleted `
          + `and are still firing: ${result.staleReplacements.join(', ')}`,
        );
      }

      // Last, so it wins over the verdicts above: whatever else this pass
      // learned, a reference we could not store is the problem to report.
      if (persistFailed) this.setState('needs_repair', { key: 'state.persistFailed' });
    } catch (error) {
      this.flowsHealthy = false;
      const { state, detail } = classifyReconcileError(
        error, this.deps.api.credentials.getStatus(),
      );
      this.setState(state, detail);
    }
  }

  /** Targets present, key still able to write — in that order of severity. */
  async assessHealth(): Promise<void> {
    await this.adapter.retrySubscriptions();
    if (!this.plan.enabled) {
      this.setState('disabled');
      return;
    }

    // Reconciliation knows things this check does not, so its verdict stands
    // until a later reconcile succeeds.
    if (!this.flowsHealthy) return;

    // Ahead of the credential leg: a key can be re-entered, but a schedule whose
    // day check runs on the wrong clock cannot be trusted to fire on the right
    // day at all, and that is the more serious of the two.
    if (!this.clock().resolved) {
      this.setState('needs_repair', { key: 'state.noTimezone' });
      return;
    }

    if (this.plan.managedFlows.length > 0 && !this.deps.api.credentials.getStatus().valid) {
      this.setState('needs_credential', { key: 'state.needsCredential' });
      return;
    }

    const assessment = await assessTargets(
      this.deps.catalog, this.plan.target, this.adapter.unwritableTargets(),
    );
    // Only over `ready`: anything worse already says more than this does.
    if (assessment.state === 'ready' && this.missedOn.length > 0) {
      this.setState('partial', {
        key: 'state.someLightsDidNotTurnOn',
        tokens: { missed: this.missedOn.length, count: this.targetIds.length },
        text: `${this.missedOn.length} of ${this.targetIds.length} lights did not turn on.`,
      });
      return;
    }
    this.setState(assessment.state, assessment.detail);
  }

  /**
   * A window that began while the app was down.
   *
   * Its on-Flow has already fired into nothing and will not fire again until
   * tomorrow, so without this a restart at 22:01 means no evening light at all.
   * The reverse case is deliberately NOT handled: a window that ENDED while we
   * were down leaves the lights as they are. Switching a user's lights off at app
   * start, on the guess that we might once have switched them on, is a worse
   * surprise than the one it prevents — and it is stated as a limit in the README
   * rather than hidden.
   */
  async catchUp(): Promise<void> {
    if (!this.plan.enabled) return;

    const { clock, resolved } = this.clock();
    if (!resolved) {
      this.refuseCatchUp('*', 'timezone unresolved — Homey clock and app clock may disagree');
      return;
    }
    if (!this.flowsHealthy) {
      this.refuseCatchUp('*', 'the last reconcile left the Flows untrustworthy');
      return;
    }

    /**
     * Overlapping windows: apply the LATEST-STARTED one only.
     *
     * `activeEntries` sorts by elapsed, so the first is the one whose values the
     * room should be showing. Applying every active entry in array order — which
     * is what this did — meant a restart inside two overlapping windows landed on
     * whichever the user happened to have added second.
     */
    const active = activeEntries(this.plan.entries, this.plan.days, clock);
    if (active.length === 0) return;

    const [{ entry }, ...superseded] = active;

    if (!this.hasTrustedOffBoundary(entry)) {
      // The window's OFF Flow is what will eventually switch these lights off
      // again. Without a reference to it, catching up means switching a
      // household's lights on with nothing scheduled to switch them off.
      this.refuseCatchUp(entry.id, 'no off boundary Flow is recorded for this schedule');
      return;
    }

    if (superseded.length > 0) {
      this.deps.log(
        `${superseded.length} other schedule(s) are also active; `
        + `applying ${entry.id}, the latest to have started`,
      );
    }

    this.deps.log(
      `Catching up schedule ${entry.id}: ${formatMinutes(entry.onAt)}–`
      + `${formatMinutes(offMinuteOf(entry))} contains ${describeClock(clock)}`,
    );
    await this.apply(entry, 'on', 'catch-up');
  }

  /**
   * Is there a stored reference to this entry's OFF Flow?
   *
   * The whole of catch-up's licence to switch lights on rests on something else
   * switching them off later. A missing off reference — a half-finished
   * reconcile, a Flow the user deleted, a dead key at first save — means there is
   * nothing to end the window, so catch-up declines rather than lighting a room
   * indefinitely.
   */
  private hasTrustedOffBoundary(entry: ScheduleEntry): boolean {
    const wanted = eventKeyFor(entry.id, 'off');
    return this.plan.managedFlows.some(ref => ref.bindingKey === wanted);
  }

  private refuseCatchUp(entryId: string, reason: string): void {
    this.catchUpRefusals.add({ at: this.now(), entryId, reason });
    this.deps.log(`Not catching up ${entryId === '*' ? 'any schedule' : entryId}: ${reason}`);
  }

  /**
   * Entry point for a boundary event arriving from a generated Flow.
   *
   * Fails closed with a reason for each refusal. Generated flow arguments are
   * user-editable, so "the Flow fired" is never on its own permission to write to
   * anyone's lights.
   */
  handleEvent(eventKey: string): { accepted: boolean; reason?: string } {
    const outcome = this.validate(eventKey);
    if (!outcome.accepted) {
      this.lastRejection = { at: this.now(), eventKey, reason: outcome.reason ?? 'refused' };

      /**
       * A retimed Flow is the one refusal worth reconciling for.
       *
       * Every other refusal describes a Flow that is fine and a moment that is
       * not — a paused schedule, the wrong day, an unresolved clock. This one
       * says the Flow itself no longer matches the plan, which is exactly what
       * `hasBeenUserEdited()` is for, and reconciliation is the only thing that
       * will put `flowEdited` on the tile. Without it the user sees a room lit
       * at the wrong hour and a device reporting `ready` until the next restart.
       *
       * Fired and forgotten, because `handleEvent` is synchronous by contract
       * and the answer to THIS event is already decided: no.
       *
       * **The gate is the point, and it was missing.** `outcome.retimed` was
       * computed, returned and read by nothing — grep found no site in `lib/` or
       * the suite — so every refusal above reconciled. A paused schedule fires
       * its Flows twice a day and is refused twice a day, and each of those was
       * a full `bridge.sync()`: every managed Flow re-read, compared and
       * possibly rewritten, for a device deliberately doing nothing. Same for a
       * wrong-day boundary and for a Homey whose timezone has not resolved.
       */
      if (outcome.retimed) {
        fireAndForget(this.reconcileFlows(), this.deps.log, 'Reconcile after a retimed boundary');
      }
      return { accepted: false, reason: outcome.reason };
    }

    const { entry, boundary } = outcome;
    fireAndForget(this.apply(entry, boundary), this.deps.log, `Schedule boundary ${eventKey}`);
    // Published from here rather than from inside `apply`, which has five exits
    // and is fire-and-forget: the clock is the same at both, and this is the one
    // place a boundary is known to have been accepted.
    this.publishValues();
    return { accepted: true };
  }

  private validate(eventKey: string):
  | { accepted: true; entry: ScheduleEntry; boundary: ScheduleBoundary }
  | { accepted: false; reason: string; retimed?: boolean } {
    const parsed = parseEventKey(eventKey);
    if (!parsed) return { accepted: false, reason: `"${eventKey}" is not a schedule event key` };

    if (!this.plan.enabled) return { accepted: false, reason: 'this schedule is paused' };

    const entry = this.plan.entries.find(e => e.id === parsed.entryId);
    if (!entry) {
      return {
        accepted: false,
        reason: `schedule "${parsed.entryId}" is not in this device's plan of ${this.plan.entries.length}`,
      };
    }

    const { clock, resolved } = this.clock();
    if (!resolved) {
      return {
        accepted: false,
        reason: 'timezone unresolved — Homey clock and app clock may disagree',
      };
    }
    if (!boundaryDayMatches(entry, this.plan.days, parsed.boundary, clock.isoWeekday)) {
      return {
        accepted: false,
        reason: `${describeClock(clock)} is not one of this schedule's days`,
      };
    }

    /**
     * And the TIME, which nothing checked.
     *
     * The day was validated from the first version; the clock never was. A user
     * who retimed a generated on-Flow from 22:00 to 15:00 in the Flow editor
     * got a lit room at 15:00 every day with the tile saying `ready`.
     * `hasBeenUserEdited()` would catch that edit — but reconciliation runs at
     * start, on a plan change and on a credential change, and there is no
     * periodic pass, so nothing looked until the next restart.
     *
     * `retimed: true` on the refusal is what makes the tile catch up now
     * rather than at that restart: see `handleEvent`.
     */
    if (!boundaryClockMatches(entry, this.plan.days, parsed.boundary, clock)) {
      return {
        accepted: false,
        retimed: true,
        reason: `${describeClock(clock)} is not when this schedule's `
          + `${parsed.boundary} boundary belongs — the Flow looks retimed`,
      };
    }

    return { accepted: true, entry, boundary: parsed.boundary };
  }

  /** Run one boundary now, whatever the clock says. Used by the Test control. */
  async testEntry(entryId: string, boundary: ScheduleBoundary): Promise<{ writes: number; skipped: number; targets: number }> {
    const entry = this.plan.entries.find(e => e.id === entryId);
    if (!entry) throw new Error('That schedule is no longer in the plan.');

    const result = await this.apply(entry, boundary, 'test');
    await this.scheduler?.drain();
    return { ...result, targets: this.targetIds.length };
  }

  private async apply(
    entry: ScheduleEntry,
    boundary: ScheduleBoundary,
    note?: string,
  ): Promise<{ writes: number; skipped: number }> {
    const current = this.lifetime.current();
    // Any boundary, a Test included, is a newer instruction than whatever the
    // last on boundary is still checking for. Synchronously, before the first
    // await, or a look could fire into the middle of this one.
    this.cancelConfirmation('superseded by a newer boundary');
    // A new boundary is a new chance: last time's misses no longer describe the room.
    if (note !== 'test' && this.missedOn.length > 0) {
      this.missedOn = [];
      fireAndForget(this.assessHealth(), this.deps.log, 'Schedule health after a new boundary');
    }
    if (this.targetIds.length === 0) {
      this.lastAction = { at: this.now(), entryId: entry.id, boundary, writes: 0, skipped: 0, note: 'no targets' };
      return { writes: 0, skipped: 0 };
    }

    // Re-read live state first. The catalog is cached and only invalidates on
    // Homey events, so planning against a stale cache is how a group action ends
    // up deciding "nothing is on" hours after the fact.
    await Promise.all(this.targetIds.map(id => this.adapter.refresh(id)));
    if (!current()) return { writes: 0, skipped: 0 };

    /**
     * An off boundary while ANOTHER window is still running.
     *
     * The save-time check refuses overlapping windows, but plans stored by
     * earlier versions already contain them and a repair is not something we can
     * demand. So: 17:00–23:00 alongside 20:00–01:00 must not go dark at 23:00.
     * The surviving window's own values are re-applied, because the room should
     * be showing them and not whatever the window that just ended left behind.
     *
     * Deliberately NOT applied to a Test, whose whole point is to do exactly
     * what was asked, and not to catch-up, which only ever plans an on.
     */
    if (boundary === 'off' && note !== 'test') {
      const survivor = this.survivingWindow(entry);
      if (survivor) {
        const kept = survivor.brightness !== undefined || survivor.temperature !== undefined
          ? this.planOn(survivor)
          : { writes: [], skipped: 0 };
        if (kept.writes.length > 0) this.scheduler?.submit(kept.writes);
        this.lastAction = {
          at: this.now(), entryId: entry.id, boundary,
          writes: kept.writes.length, skipped: 0,
          note: `kept on — schedule "${survivor.id}" still active`,
        };
        this.deps.log(
          `Not switching off for ${entry.id}: schedule ${survivor.id} is still running`,
        );
        return { writes: kept.writes.length, skipped: 0 };
      }
    }

    const plan = boundary === 'on' ? this.planOn(entry) : this.planOff();

    if (!this.scheduler) {
      // Recorded rather than swallowed: an intent counted as N writes while
      // nothing was queued looks exactly like a working app with no effect.
      this.deps.log('No scheduler: the schedule runtime is not started, so writes were dropped');
      this.lastAction = {
        at: this.now(), entryId: entry.id, boundary,
        writes: 0, skipped: plan.skipped, note: 'dropped — runtime not started',
      };
      return { writes: 0, skipped: plan.skipped };
    }

    const batch = this.scheduler.submit(plan.writes);
    this.lastAction = {
      at: this.now(), entryId: entry.id, boundary,
      writes: plan.writes.length, skipped: plan.skipped,
      ...(note ? { note } : {}),
    };
    // Catch-up included — it is an on boundary the app was late for, and the
    // lamps are owed exactly the same. A Test is not: it reports its own
    // outcome on the screen that pressed it.
    if (boundary === 'on' && note !== 'test' && this.plan.confirmOn === true) {
      this.armConfirmation(entry);
    }
    if (note === 'test') {
      await this.scheduler.drain();
      return { writes: acceptedTargets(await batch.completion), skipped: plan.skipped };
    }
    return { writes: plan.writes.length, skipped: plan.skipped };
  }

  /**
   * Another window that is still running at the moment `firing` ends.
   *
   * The latest-started one, for the same reason catch-up picks it: it is the one
   * whose values the room should be showing. Returns nothing when the clock
   * cannot be resolved — an off event we cannot place in time is not a reason to
   * leave a household's lights on.
   */
  private survivingWindow(firing: ScheduleEntry): ScheduleEntry | null {
    const { clock, resolved } = this.clock();
    if (!resolved) return null;

    const others = this.plan.entries.filter(entry => entry.id !== firing.id);
    return activeEntries(others, this.plan.days, clock)[0]?.entry ?? null;
  }

  /**
   * "On" is up to three intents against the same lights: power, then brightness,
   * then warmth. They are composed rather than expressed as one new intent type
   * because the planner already knows how to skip a target that cannot dim, and
   * the write queue already orders onoff before dim so the level lands on a lit
   * lamp. Brightness is stored as Homey's own `dim`, so it is written as it is.
   */
  private planOn(
    entry: ScheduleEntry,
    deviceIds: readonly string[] = this.targetIds,
  ): { writes: PlannedWrite[]; skipped: number } {
    const ids = [...deviceIds];
    const plans = [planIntent({ type: 'power', value: true }, ids, this.cache, DEFAULT_BEHAVIOR)];

    const brightness = this.brightnessFor(entry);
    if (brightness !== undefined) {
      plans.push(planIntent(
        { type: 'brightness_absolute', value: brightness },
        ids, this.cache, DEFAULT_BEHAVIOR,
      ));
    }
    /**
     * Colour and colour temperature are the SAME leg, split by what each lamp
     * can do — the arrangement the curve runtime already uses, and for the same
     * reason.
     *
     * A block may declare a palette colour. A lamp that can take one gets hue
     * and saturation; a lamp that cannot gets the block's `temperature`, which
     * is derived from that colour by the sanitiser and is why `temperature` is
     * present whenever `color` is. So what a block does is the same decision on
     * every lamp in the room, rather than one thing on the colour bulbs and
     * nothing on the rest.
     *
     * Split per DEVICE, never per write (platform §6): `planColor` and
     * `planTemperature` each emit `light_mode` ahead of the value it enables,
     * and filtering the individual writes would drop the mode — a string — on
     * any numeric comparison and leave the lamp on the colour it last held.
     */
    const colorful = entry.color !== undefined ? paletteColor(entry.color) : undefined;
    const colorCapable = colorful
      ? ids.filter(id => this.cache.supports(id, 'light_hue'))
      : [];
    const temperatureOnly = ids.filter(id => !colorCapable.includes(id));

    if (colorful && colorCapable.length > 0) {
      plans.push(planIntent(
        { type: 'color_absolute', hue: colorful.hue, saturation: colorful.saturation },
        colorCapable, this.cache, DEFAULT_BEHAVIOR,
      ));
    }
    if (entry.temperature !== undefined && temperatureOnly.length > 0) {
      plans.push(planIntent(
        { type: 'temperature_absolute', value: entry.temperature },
        temperatureOnly, this.cache, DEFAULT_BEHAVIOR,
      ));
    }

    return {
      writes: plans.flatMap(p => p.writes),
      // Only the power leg's skips are a real miss; a lamp that cannot dim is
      // not a failed schedule, it is a lamp.
      skipped: plans[0].skipped.length,
    };
  }

  /**
   * What brightness this window comes on at: the number the user set, or what
   * the daylight asks for.
   *
   * Sampled ONCE, here, at the boundary. A schedule fires AT a time and does not
   * follow anything afterwards — that is what a Room-sensing Light is for — and it is
   * stated as a limit in the README and the FAQ rather than left to be
   * discovered.
   *
   * Every path back to the stored number is deliberate rather than defensive:
   * no flag, no response on the plan, no evaluator wired, or an evaluator that
   * cannot tell how light it is. The stored brightness is the fallback in all
   * four, which is the reason it is kept beside the flag instead of replaced by
   * it — a window that came on at nothing would be worse than one that came on
   * at the level somebody chose last month.
   */
  private brightnessFor(entry: ScheduleEntry): number | undefined {
    return entry.brightness;
  }

  /**
   * Start checking that an on boundary's lamps came on. See CONFIRM_DELAYS_MS.
   *
   * Every target is owed, including lamps that were already on: the first look
   * clears those at no cost, and deciding "already on" here would read the
   * catalogue's cached view, which `apply` has only just refreshed for a reason.
   */
  private armConfirmation(entry: ScheduleEntry): void {
    if (this.targetIds.length === 0) return;
    const record: ScheduleConfirmation = {
      at: this.now(), entryId: entry.id, resends: 0, missing: [...this.targetIds], outcome: 'running',
    };
    this.lastConfirmation = record;
    this.confirming = {
      record, entry, boundaryAt: this.now(), owed: new Set(this.targetIds), look: 0, timer: null,
    };
    this.scheduleLook();
  }

  /** The looks: the three in CONFIRM_DELAYS_MS, then a verdict after the last resend. */
  private scheduleLook(): void {
    const confirming = this.confirming;
    if (!confirming) return;
    const looks = [...CONFIRM_DELAYS_MS, CONFIRM_DELAYS_MS[CONFIRM_DELAYS_MS.length - 1]! + CONFIRM_DELAYS_MS[0]!];
    const due = confirming.boundaryAt + looks[confirming.look]!;
    confirming.timer = this.timers.setTimeout(() => {
      confirming.timer = null;
      fireAndForget(this.look(confirming, confirming.look === looks.length - 1), this.deps.log, 'Schedule confirmation');
    }, Math.max(0, due - this.now()));
  }

  private async look(confirming: NonNullable<ScheduleRuntime['confirming']>, final: boolean): Promise<void> {
    const current = this.lifetime.current();
    const live = () => this.confirming === confirming && current();

    // A lamp that has left the plan's targets is not ours to switch on.
    for (const id of [...confirming.owed]) if (!this.targetIds.includes(id)) confirming.owed.delete(id);
    await Promise.all([...confirming.owed].map(id => this.adapter.refresh(id)));
    if (!live()) return;

    for (const id of [...confirming.owed]) {
      if (this.cache.state(id).actualOn === true) confirming.owed.delete(id);
    }
    const missing = [...confirming.owed];
    confirming.record.missing = missing;

    if (missing.length === 0) {
      this.endConfirmation(confirming, 'all_on');
      return;
    }
    if (final || !this.scheduler) {
      this.endConfirmation(confirming, 'gave_up');
      this.deps.log(`Gave up on ${missing.length} light(s) that did not turn on: ${missing.join(', ')}`);
      this.missedOn = missing;
      await this.assessHealth();
      return;
    }

    const resend = this.planOn(confirming.entry, missing);
    if (resend.writes.length > 0) this.scheduler.submit(resend.writes);
    confirming.record.resends += 1;
    this.deps.log(
      `Resent schedule "${confirming.entry.id}" to ${missing.length} light(s) still off `
      + `(resend ${confirming.record.resends} of ${CONFIRM_DELAYS_MS.length})`,
    );
    confirming.look += 1;
    this.scheduleLook();
  }

  private endConfirmation(
    confirming: NonNullable<ScheduleRuntime['confirming']>,
    outcome: Exclude<ScheduleConfirmation['outcome'], 'running'>,
    reason?: string,
  ): void {
    if (confirming.timer !== null) this.timers.clearTimeout(confirming.timer);
    confirming.timer = null;
    confirming.record.outcome = outcome;
    if (reason !== undefined) confirming.record.reason = reason;
    if (this.confirming === confirming) this.confirming = null;
  }

  /** Synchronous, so `stop()` can call it before its first await (platform §17). */
  private cancelConfirmation(reason: string): void {
    if (this.confirming) this.endConfirmation(this.confirming, 'cancelled', reason);
  }

  private planOff(): { writes: PlannedWrite[]; skipped: number } {
    const plan = planIntent({ type: 'power', value: false }, this.targetIds, this.cache, DEFAULT_BEHAVIOR);
    return { writes: plan.writes, skipped: plan.skipped.length };
  }

  /** Devices or zones changed: re-resolve without tearing the queue down. */
  async refreshTargets(): Promise<void> {
    return this.lifetime.run(async current => {
      const next = await resolveSnapshot(this.resolver, this.plan.target);
      if (!current()) return;
      // See target-snapshot.ts: the id list cannot see a light re-paired under
      // the same id with a different dim range, and a schedule that clamps to
      // the old range writes the wrong level twice a day for as long as it runs.
      if (this.snapshot && this.snapshot.fingerprint === next.fingerprint) return;

      const { removed } = diffTargets(this.snapshot, next);
      // Revoke membership before awaiting teardown, so concurrent ticks cannot
      // enqueue fresh commands for a target we are already releasing.
      this.targetIds = next.ids;
      for (const deviceId of removed) {
        this.scheduler?.cancelTarget(deviceId);
        await releaseTarget(deviceId, {
          unsubscribe: id => this.adapter.unsubscribe(id),
          cancelPending: id => this.adapter.cancelPending(id),
          cache: this.cache,
        });
        if (!current()) return;
      }

      this.snapshot = next;
      this.targetNames = next.names;
      this.resolver.primeCache(next.devices, this.cache);
      this.deps.log(`Schedule targets re-resolved: ${next.ids.length} light(s)`);

      await this.assessHealth();
    });
  }

  async updatePlan(plan: SchedulePlan): Promise<void> {
    this.plan = plan;
    await this.stop();
    await startRuntime(this, () => this.start(), this.deps.log);
  }

  async stop(): Promise<void> {
    // First, and synchronously: a look firing after teardown would switch a
    // lamp on for a schedule that has been told to stand down.
    this.cancelConfirmation('runtime stopped');
    // And what the last one missed: a restart is a plan change or a pause, and
    // either makes "these did not come on" a statement about the old plan.
    this.missedOn = [];
    this.scheduler?.stop();
    this.adapter.suspend();
    return this.lifetime.stop(async () => {
      this.scheduler?.stop();
      this.scheduler = null;
      // The adapter's pending post-write checks outlive this runtime unless
      // released — one firing after teardown would switch a light on 1.5 s after
      // the schedule was told to stand down.
      await cleanupResources([
        () => this.adapter.unsubscribeAll(),
      ], this.deps.log);
      this.cache.clear();
      this.targetIds = [];
      this.targetNames = [];
      // Or the next refresh diffs the new plan's targets against the old plan's.
      this.snapshot = null;
    });
  }

  /** Remove only what this schedule demonstrably owns. */
  async destroy(): Promise<void> {
    await this.stop();
    await this.deps.bridge.removeAll(this.controllerId, this.plan.managedFlows);
  }

  /** See `VisibleState`, which owns the when-did-it-move rule. */
  private setState(state: ControllerState, detail?: StateDetail): void {
    this.visible.set(state, detail);
  }


  /**
   * Controls the flow compiler declined, from the last reconcile.
   *
   * Kept as state rather than only logged: it is the difference between a
   * mapping row that is configured and one that is configured AND compiles,
   * and only the second one will ever move a light.
   */
  private unsupported: Array<{ bindingKey: string; reason: string }> = [];

  /**
   * Flows the last reconcile could not delete. See ScheduleDiagnostics for why
   * this is state rather than a log line.
   */
  private staleFlows: string[] = [];


  /** The target set this runtime is built against. See the controller's. */
  private snapshot: TargetSnapshot | null = null;

  /** Never exposes secrets or unrelated Homey configuration. */
  diagnostics(): ScheduleDiagnostics {
    const timezone = this.deps.timezone();
    const { clock, resolved } = this.clock();
    return {
      controllerId: this.controllerId,
      kind: 'schedule',
      name: this.deps.displayName(),
      state: this.visible.current,
      enabled: this.plan.enabled,
      // The two facts every "it fired at the wrong time" report needs, and the
      // only place the resolved timezone is visible at all.
      timezone: timezone ?? 'process-local',
      // Whether that zone was actually USED. A named zone the ICU build cannot
      // resolve falls back silently, and this device type refuses to fire on a
      // clock it does not trust — so the flag is the first thing to read.
      timezoneResolved: resolved,
      localTime: describeClock(clock),
      // One day set for the whole schedule now, so it is reported once rather
      // than repeated on every window.
      days: this.plan.days ?? 'every day',
      entries: this.plan.entries.map(entry => ({
        id: entry.id,
        on: formatMinutes(entry.onAt),
        off: formatMinutes(offMinuteOf(entry)),

        ...(entry.brightness !== undefined ? { brightness: entry.brightness } : {}),
        ...(entry.temperature !== undefined ? { temperature: entry.temperature } : {}),
        active: activeWindowStartDay(entry, this.plan.days, clock) !== null,
        end: entry.end,
      })),
      targetIds: this.targetIds,
      targetNames: this.targetNames,
      managedFlows: this.plan.managedFlows,
      lastAction: this.lastAction,
      lastRejection: this.lastRejection,
      catchUpRefusals: this.catchUpRefusals.entries(),
      unsupported: this.unsupported,
      // Still live, still firing, and nothing else can show them.
      staleReplacements: this.staleFlows,
      confirmOn: { enabled: this.plan.confirmOn === true, last: this.lastConfirmation },
      // How many times the VISIBLE state has moved. A device stuck on a
      // stale message with a rising revision means the device layer is not
      // rendering what it is being told.
      stateRevision: this.visible.revision,
      recentFailures: this.adapter.failures(),
      recentWrites: this.adapter.writes(),
      schedulerReady: this.scheduler !== null,
      credential: this.deps.api.credentials.getStatus(),
    };
  }
}
