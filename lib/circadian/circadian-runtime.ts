import { acceptedTargets } from '../outputs/test-outcome';
import type { EvidenceSink } from '../support/evidence-sink';
import {
  ControlHistory, expireOverrides, noteOverrideReport,
  type ControlAction, type OverrideRecord, type TargetDecision,
} from '../runtime/control-diagnostics';
import { RuntimeLifetime, cleanupResources, startRuntime } from '../runtime/runtime-resources';
import type { HomeyApiService } from '../homey-api-service';
import type { DeviceCatalog } from '../device-catalog';
import { sunAnchorContext, zonePoints, zoneValueAt } from './simple-curve';
import type { AnchorContext } from './circadian-curve';
import { CommandScheduler, type WriteOutcome } from '../outputs/command-scheduler';
import { LightTargetAdapter, type WriteRecord } from '../outputs/light-target-adapter';
import { TargetResolver } from '../outputs/target-resolver';
import {
  validCapabilityValue,
  FADE_OUT_GRACE_MS,
  FADE_OUT_MIN_MS,
  OVERRIDE_SETTLE_MS,
  withinOverrideTolerance,
  TargetStateCache,
  stepFromDecimals,
  type LiveValues,
} from '../outputs/target-state-cache';
import { AXES_FOR_MODE, planIntent, type Capability, type PlannedWrite } from '../outputs/intent-planner';
import { DEFAULT_BEHAVIOR } from '../mapping/mapping-types';
import type { ControllerState, StateDetail } from '../profiles/controller-profile';
import { assessTargets } from '../runtime/target-health';
import {
  diffTargets, isUnavailable, releaseTarget, resolveSnapshot, type TargetSnapshot,
} from '../outputs/target-snapshot';
import { fireAndForget } from '../support/async';
import { withDefaults, type Timers } from '../support/timers';
// The Homey's own wall clock is not schedule-specific — it lives under
// lib/schedules/ because that is where it was needed first. Importing it beats
// a second copy of the Intl handling and its fallback.
import { describeClock, localNow, localNowResolved } from '../time/local-clock';
import { nextPointAfter, resolvePoints, valueAt, type CurveValue } from './circadian-curve';
import {
  formatMinutes, preStagesLamp, type CircadianPlan, type CircadianPoint,
} from './circadian-types';
import { messageOf } from '../support/homey-errors';
import { VisibleState } from '../runtime/visible-state';
import { ValueBoard, VALUE_CAPABILITIES, type PublishedValues } from '../runtime/published-values';
import { keepsLightsUpdated } from '../runtime/writes-lights';

/**
 * One circadian light, live.
 *
 * There are no Flows here and there is no clock to wait for. A schedule fires at
 * boundaries, which is why it delegates timekeeping to the Flow engine
 * (platform §9); a circadian curve has a value at every minute, so the runtime
 * simply asks the curve where it is whenever it has reason to. It has three:
 *
 *  1. **A light was switched on.** The reason this feature exists. Homey reports
 *     the rising edge of `onoff` over the capability subscription we already
 *     hold, and the right colour goes out immediately — so a lamp is correct
 *     however it was switched on: the wall switch, the Hue app, another Flow, a
 *     Lightkeeper remote.
 *  2. **The tick**, once a minute from the manager's single shared timer. Only
 *     lights that are on, only where the curve has moved by at least one step of
 *     the capability's own resolution.
 *  3. **Start, and any change of plan or targets**, so a restart mid-evening
 *     corrects the room rather than waiting for the next minute.
 *
 * Everything reached from here is shared with the remote controller and the
 * schedule: the same resolver, capability cache, write planner and write queue.
 */

export interface CircadianRuntimeDeps {
  /** @see WriteRecord — one app-wide log of every write by ANY runtime. */
  onWriteResult?: (entry: WriteRecord) => void;
  onEvidence?: EvidenceSink;
  api: HomeyApiService;
  catalog: DeviceCatalog;
  /** The Homey's IANA timezone, or undefined to fall back to process-local. */
  timezone: () => string | undefined;
  /** The device's name, for logs and diagnostics. */
  displayName: () => string;
  now?: () => number;
  /** Injectable so the pre-stage probe does not cost tests a real 1.5 seconds. */
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
  /**
   * The same, as one object — the shape the managers hand every runtime. The
   * piecemeal members above win over it where both are given.
   */
  timers?: Partial<Timers>;
  log: (...args: unknown[]) => void;
  onStateChange: (state: ControllerState, detail?: StateDetail) => void;
  /**
   * Kept even though there are no managed Flows to persist: pre-staging can turn
   * ITSELF off after observing a light come on, and that verdict has to survive a
   * restart or the same lamp gets switched on again tomorrow night.
   */
  onPlanChange: (plan: CircadianPlan) => Promise<void>;
  /**
   * Which device type registered this runtime. Defaults to 'curve', because a
   * plan of points is what this runtime natively takes — a circadian light's two
   * ends are expanded into points by its device layer before they get here.
   */
  kind?: 'circadian' | 'curve';
  /**
   * Where the Homey is, for the boundaries a circadian light anchors to the sun.
   *
   * OPTIONAL, so the pairing screen's ephemeral rigs and every existing test
   * keep working unchanged — and because a Colour Curve Light, which owns its points
   * outright, never asks. Read per call rather than cached, so a corrected
   * location needs no restart; `usableLocation` is what refuses a Homey that has
   * never been told where it is, and the fixed-hours fallback is what happens
   * then.
   */
  location?: () => unknown;
}

export interface CircadianAction extends ControlAction {
  at: number;
  reason: string;
  /**
   * Absent when the pass stopped before it read the curve — see `detail`.
   *
   * And on a coloured segment it is NOT what the lamps were sent: a lamp that
   * can take a colour gets `color` below, and `warmth` is the fallback for the
   * temperature-only lamps in the same target set (see CurveValue.warmth). So
   * read the two together, never `warmth` alone.
   */
  warmth?: number;
  brightness?: number;
  /** What a colour-capable lamp was actually sent, where the segment has one. */
  color?: { hue: number; saturation: number };
  /**
   * The palette colour(s) `color` was built from, as locale keys.
   *
   * Here for the same reason it is on CurveValue: a blended hue is no longer any
   * palette entry, so this is the only thing that can NAME what the lights are
   * doing in a bug report.
   */
  colorLabelKeys?: readonly string[];
  writes: number;
  skipped: number;
  /**
   * Why a pass did nothing, where it stopped before planning any writes.
   *
   * `lastAction` used to be left untouched on those paths, so its `at` was the
   * last pass that DID something — minutes or hours old — and a switched-off
   * plan was indistinguishable from a runtime that had silently stopped
   * ticking. Recorded rather than skipped, because "nothing to do" and "nothing
   * happening" are the two answers a bug report has to tell apart.
   */
  detail?: string;
}

/**
 * How far a colour must move on the wheel before a write is worth making.
 *
 * `light_hue` carries no `decimals` in `homey-lib`, so unlike a colour
 * temperature there is no declared resolution to compare against. 0.03 of a turn
 * is about 11 degrees of hue — finer than the eye on a wall, and coarse enough
 * that a two-hour blend between two palette colours costs a handful of writes
 * rather than one per tick.
 *
 * It was 0.01 while `mixColors` blended round the WHEEL, where saturation barely
 * moved and the hue crossed 0.47 of a turn over a whole segment. Blending across
 * the DISC travels a longer path — out towards the pale middle and back — so at
 * 0.01 the same segment crossed more than twice as many steps: measured over all
 * 28 palette pairs on a two-hour segment, 95 writes at worst and 43 on average,
 * about one per lamp per 1.3 minutes, against the "one write per light every few
 * minutes" this file promises below. At 0.03 it is 45 and 17 — one write every
 * 2.7 to 6.9 minutes, which is where the wheel-blend sat (42 and 27).
 *
 * Widening the deadband rather than shortening the path is the right way round:
 * the path length is what makes the blend honest (see `mixColors`), and 0.03 of
 * a turn is still below what anyone sees on a wall.
 */
const COLOR_STEP = 0.03;


/**
 * Mirrors the adapter's own post-write check, in the opposite direction.
 *
 * **Open question, answerable only on hardware:** which of `onoff`, `dim` and
 * the colour axes a Hue bridge reports FIRST when a lamp is switched back on at
 * the wall. 1.5 s is written for the worst ordering — long enough that a lamp
 * reporting its colour before its `onoff` is still seen as the same event — and
 * the only way to shorten it is to watch a real bridge's event order.
 */
const PRE_STAGE_CHECK_MS = 1500;

/**
 * How long "Test my lights" lets a lamp it has just switched back on settle
 * before giving it back its own values.
 *
 * Measured on 25 October 2026 on a Tuya bulb (`com.tuya2`) that keeps a
 * colour temperature written while it is off: switched on, it applies that
 * held value a few hundred milliseconds AFTER acking the `onoff` write. A
 * warmth sent 0 or 300 ms after the ack was overwritten every time; 600, 1000
 * and 2500 ms all landed. So the restore put the test's own warmth back on
 * three of four Porch lamps, and the lamps the test exists to pass were
 * exactly the ones it left changed. Twice the longest failing gap, and paid
 * once per lamp in parallel, so the whole test stays well inside the 20 s a
 * pair view waits.
 */
export const RESTORE_SETTLE_MS = 1000;

/**
 * The capabilities a write to an OFF lamp can be a pre-stage write on.
 *
 * Both axes, and the omission of the second was the bug. Pre-staging is a
 * colour-only idea — brightness is never sent to an off lamp, because a `dim`
 * write turns one on (platform §12) — but "colour" means a colour TEMPERATURE
 * on a lamp that has one and a HUE on a lamp that does not, and `planWrites()`
 * routes a colour-capable lamp away from the temperature leg by construction.
 * So during a Colour Curve Light's coloured segments the probe was armed by nothing at
 * all, and §12's promise that pre-staging is "self-disabling, and persists that"
 * could not fire: a lamp that wakes from a hue write repeated the surprise every
 * night.
 *
 * Keyed on `light_hue` rather than on saturation or mode, because mode and
 * saturation ride in the same batch — the same reason `noteOutcomes()` commits
 * the pair off the hue outcome and its sibling saturation together.
 */
const PRE_STAGE_CAPABILITIES: readonly Capability[] = ['light_temperature', 'light_hue'];

/**
 * How many ticks in a row a lamp may refuse a colour while off before this
 * runtime stops offering it one.
 *
 * The third outcome of writing to an off lamp is that the integration declines
 * it outright (platform §6), and unlike the second it is neither a surprise nor
 * recoverable: measured 4 September 2026, 4 of 13 Hue bulbs behind one bridge
 * answered `is "soft off", command (.color_temperature.mirek) may not have
 * effect` every single time, while 9 on the same bridge took the write and
 * stayed off. Left alone, a curve retried the refused write once a minute for
 * as long as the household had the lamp switched off — some six hundred rejected
 * writes a night, per lamp, filling the bounded write and failure logs with the
 * one thing nobody needs to see six hundred times.
 *
 * Three because a tick is a minute, so three is three minutes: a decline costs
 * nothing, so there is no reason to be quick about it, and more than one is
 * needed or a single transient rejection parks a lamp for the evening.
 *
 * Deliberately NOT the same constant as `LightTargetAdapter.UNWRITABLE_AFTER_WRITES`,
 * which happens to share the number. That one asks "is this lamp reachable at
 * all"; this one asks "is it worth offering this lamp a colour while it is off",
 * and the two would drift apart the moment either question changed.
 */
const PRE_STAGE_DECLINES_BEFORE_SKIP = 3;

/**
 * How many off-periods in a row a lamp may refuse EVERYTHING it is offered
 * before this runtime stops re-testing it on every switch-on.
 *
 * `PRE_STAGE_DECLINES_BEFORE_SKIP` above bounds one off-period; this bounds the
 * sequence of them, and without it the first bound is worth much less than it
 * looks. The inner streak is cleared by the rising edge of `onoff`, on the
 * argument that each off-period should re-test once — which is sound in a room
 * somebody enters twice an evening and worthless in one on a motion sensor.
 * Measured on the reference Homey, 17 September 2026: a living room with 100
 * power transitions in 11 071 s, one every ~112 s, five lamps, every one of them
 * answering `is "soft off"` to every colour it was ever offered. The inner bound
 * held each off-period to three futile writes and the room's duty cycle then
 * bought about 326 of them a day — HALF of that device's entire write volume,
 * failing deterministically, for a fact re-derived from scratch every two
 * minutes.
 *
 * Three rather than one because a single fully-declined off-period can be a
 * transient bridge state, and parking a healthy lamp for a day on that evidence
 * is the worse error of the two. Three consecutive is roughly five minutes of
 * proof at that duty cycle and still removes ~95% of the waste.
 *
 * This is the counterpart `verifyStayedOff()` never had. That one learns
 * "pre-staging switches THIS lamp on" and disables the feature device-wide and
 * persistently; nothing learned "pre-staging never works on this lamp", so the
 * one failure that is both deterministic and harmless was the one re-tested
 * forever.
 */
const PRE_STAGE_DECLINED_PERIODS_BEFORE_BACKOFF = 3;

/**
 * How long a lamp stands down before it is offered a colour while off again.
 *
 * A day, because the facts that would change the answer move on that scale or
 * slower: a bulb replaced under the same id, bridge firmware, a lamp that is now
 * merely off rather than "soft off". Cheap to be wrong in either direction — too
 * long costs one switch-on's worth of late colour, too short costs three writes.
 *
 * Not a timer: there is nothing to fire. It is read on the rising edge of
 * `onoff`, which is the only moment the answer is used, so a lamp nobody touches
 * for a week costs nothing at all while it waits.
 */
const PRE_STAGE_RETEST_MS = 24 * 60 * 60_000;

/** One lamp's answer to "Test my {n} lights". See `probePreStageAll()`. */
export interface PreStageLampResult {
  deviceId: string;
  name: string;
  /** It stayed off while it was given a colour, so it may be set in advance. */
  ok: boolean;
  /** Put back the way the test found it. */
  restored: boolean;
  /** Why not, in words a log can carry. Absent on a pass. */
  reason?: string;
  /**
   * It takes neither warmth nor this curve's colour, so it was not tested and
   * did nothing wrong: at most its brightness follows, and never while it is
   * off. Its own field because the screen says something else for it than for a
   * lamp that came on.
   */
  noColour?: true;
}

/**
 * What `diagnostics()` returns. See ControllerDiagnostics for why it is typed.
 *
 * No `credential` field, and its absence is the feature: this device type
 * generates no Flows, so no API key is involved in anything it does (platform
 * §12).
 */
export interface CircadianDiagnostics extends ReturnType<ControlHistory<CircadianAction>['snapshot']> {
  sampledAt: number;
  writeHistory: ReturnType<LightTargetAdapter['writeHistory']>;
  controllerId: string;
  /**
   * Which DEVICE TYPE this runtime belongs to.
   *
   * One registry serves both — a circadian light and a Colour Curve Light are the same
   * engine, and sharing the registry is what keeps §12's one-timer property true
   * across two device types. This is what tells them apart on a settings page and
   * in a bug report.
   */
  kind: 'circadian' | 'curve';
  /** See ControllerDiagnostics.stateRevision. */
  stateRevision: number;
  name: string;
  state: ControllerState;
  enabled: boolean;
  /** "It went the wrong colour at the wrong time" is usually a timezone answer. */
  timezone: string;
  localTime: string;
  /**
   * `color` is the palette id a Curve point declares, and it is the field that
   * DRIVES a colour-capable lamp — `warmth` on such a point is only the fallback
   * for lamps that cannot take a colour. It was dropped from this projection
   * once, which left a coloured point indistinguishable from a temperature point
   * at the same warmth: exactly the field a "my Colour Curve Light went the wrong
   * colour" report needs.
   */
  points: Array<{
    id: string; at: string; warmth: number; brightness?: number;
    color?: string;
  }>;
  /** Where the curve is now, and where it goes next. */
  now: CurveValue | null;
  nextPoint: { id: string; at: string; inMinutes: number } | null;
  adjustBrightness: boolean;
  preStage: boolean;
  /** The lamps the test proved safe. Empty with `preStage` is "chosen, untested". */
  preStageLights: string[];
  /** False on a device that only publishes; see lib/runtime/writes-lights.ts. */
  writesLights: boolean;
  /** The LAST lamp struck off `preStageLights` for coming on, and when. */
  preStageDisabled: { at: number; deviceId: string } | null;
  targetIds: string[];
  targetNames: string[];
  targets: Array<{
    id: string;
    on: boolean | null;
    canWarm: boolean;
    /** False here and on both colour axes is a lamp nothing can drive. */
    canDim: boolean;
    /**
     * Whether this lamp takes the colour leg rather than the temperature one.
     *
     * A colour-only lamp is one a coloured curve drives perfectly well, and it
     * reported `canWarm: false` with nothing beside it — which reads as a lamp
     * the runtime cannot do anything with.
     */
    canColor: boolean;
    /**
     * A light somebody has taken over by hand. Reported because one that stopped
     * following the curve on purpose looks exactly like one that stopped by
     * accident.
     */
    overridden: boolean;
    override: OverrideRecord | null;
    reported: ReturnType<TargetStateCache['reportedValues']>;
    /**
     * What we last sent this lamp, in DEVICE values, and when.
     *
     * `dim` rather than `brightness` on purpose: it is the value the lamp was
     * given, after quantisation to the lamp's own resolution and `litDim()`,
     * so it can differ from `now.brightness` in the last place.
     *
     * `color` comes from a different map than the other two, because a
     * temperature write voids a recorded colour and a colour write voids a
     * recorded warmth — see noteOutcomes. Whichever is present is the axis this
     * lamp is currently being driven on.
     */
    lastWritten: {
      at: number;
      dim?: number;
      warmth?: number;
      color?: { hue: number; saturation: number };
    } | null;
    /**
     * This lamp refuses a colour while it is off, so pre-staging has stopped
     * offering it one. See PRE_STAGE_DECLINES_BEFORE_SKIP.
     *
     * Reported because `preStage: true`, this lamp `on: false`, and no writes
     * going to it are three facts that together read as a broken runtime. This
     * is the fourth, and it is what makes them read as a working one. Distinct
     * from the device-level `preStageDisabled` on purpose: conflating them is
     * how a reader would conclude pre-staging had been switched off for every
     * lamp rather than declined by one.
     *
     * `reason` is the integration's own sentence, kept because once we stop
     * writing it ages out of the bounded `recentFailures` and this becomes the
     * only surviving record of why.
     */
    preStageDeclined?: { at: number; count: number; reason: string };
    /**
     * And how many off-periods IN A ROW it has done that for, with the moment it
     * is next re-tested. See PRE_STAGE_DECLINED_PERIODS_BEFORE_BACKOFF.
     *
     * Beside `preStageDeclined` rather than folded into it, because they answer
     * different questions and a reader needs both: that one says what this lamp
     * did while it was last off, this one says whether the runtime has stopped
     * asking. Without it, "no writes, and a decline record that is now hours
     * old" reads as a runtime that has forgotten about the lamp — which is what
     * the suppression looks like from the outside when it is working.
     *
     * `retestAt: null` means the run is still being counted and the lamp is
     * still being offered a colour every off-period.
     */
    preStageBackoff?: { periods: number; retestAt: number | null };
    /**
     * Writes this lamp acknowledged and did not act on, per capability, most
     * recent run only. Absent when there are none, which is the normal case.
     *
     * Here because `ineffectiveWrite` in the target-state cache turns a lamp
     * that ignores us from a LOUD wrong answer into a quiet right one: it no
     * longer stands the device down claiming somebody took the lamp over. The
     * failure it leaves behind is silence, and a lamp nothing can move has to be
     * legible as exactly that rather than as a runtime with nothing to do.
     */
    ignoredWrites?: Record<string, number>;
    /**
     * And writes it acknowledged and then took more than one report to reach,
     * per capability. Absent when there are none.
     *
     * The same argument as `ignoredWrites` one axis over: `approachingWrite`
     * stops a slow fade reading as a person, and a lamp that needs ninety
     * minutes to accept a colour temperature must not become invisible in the
     * process. Read the two together — ignored means it never moved, and
     * approaching means it moved, eventually.
     */
    approachingWrites?: Record<string, number>;
    /**
     * And reports of a lamp on its way OFF — part-way down, a median of half a
     * minute before it says so. Absent when there are none.
     *
     * One number rather than a map, unlike the two above: switching off is not
     * an axis, it is the lamp leaving. The daylight runtime carries its twin
     * for the same reason and under the same name.
     */
    fadeOutOverrides?: number;
  }>;
  lastAction: CircadianAction | null;
  recentFailures: readonly unknown[];
  recentWrites: readonly WriteRecord[];
  schedulerReady: boolean;
}

export class CircadianRuntime {
  private readonly lifetime = new RuntimeLifetime();
  private readonly cache = new TargetStateCache(() => this.now());
  private readonly adapter: LightTargetAdapter;
  private readonly resolver: TargetResolver;
  private scheduler: CommandScheduler | null = null;
  private targetIds: string[] = [];
  private targetNames: string[] = [];
  private readonly visible: VisibleState;
  private lastAction: CircadianAction | null = null;
  private readonly history = new ControlHistory<CircadianAction>((type, data) =>
    this.deps.onEvidence?.(type, { controllerId: this.controllerId, action: data }));

  /**
   * Lights somebody has taken control of by hand, and when.
   *
   * Per device, never persisted: a restart is a clean slate, which is the right
   * bias for a feature whose whole job is to be correct by default. Cleared by
   * either edge of `onoff` — "switch it off and on again" is the gesture people
   * already have for putting a light back to how it ought to be — and, failing
   * that, by `expireOverrides()` after `OVERRIDE_EXPIRY_MS`. The second half is
   * not a nicety: the gesture assumes a person raised the override, and a lamp
   * that quietly reverts our writes raises one just as well. See the constant
   * for the four days of evidence that put it there.
   */
  private readonly overrides = new Map<string, OverrideRecord>();
  /** Per device: overrides that turned out to be the lamp fading out. See FADE_OUT_GRACE_MS. */
  private readonly fadeOuts = new Map<string, number>();

  /** What we last sent each light, in DEVICE values, and when. */
  private readonly lastWritten = new Map<string, { warmth?: number; brightness?: number; at: number }>();

  /** Set when pre-staging disabled itself; reported in diagnostics, never hidden. */
  private preStageDisabled: { at: number; deviceId: string } | null = null;

  /**
   * Lamps that have refused a colour while off, and how often in a row.
   *
   * Per LAMP and in memory, which is the whole difference between this and
   * `preStageDisabled` above. That one is device-wide and PERSISTED because the
   * fact it records — a colour write switched a lamp on — is a user-visible
   * surprise about an integration that must not repeat tomorrow night. A
   * decline is neither: nothing happens to the lamp at all, and it is measured
   * to be per-lamp rather than per-integration (4 refusing against 9 staging on
   * one bridge, 4 September 2026). Firing the device-wide switch on it would
   * take pre-staging away from the nine lamps that demonstrably work, on the
   * evidence of four that do not.
   *
   * Not persisted, for the same reason the overrides are not: the fact costs
   * one write to re-derive, and it can go stale invisibly — new firmware, a
   * bulb replaced under the same id, a lamp that is now merely off rather than
   * "soft off". Stored, it would be undetectable and unfixable.
   */
  private readonly preStageDeclines =
    new Map<string, { at: number; count: number; reason: string }>();

  /**
   * The outer half of the same question: how many off-periods IN A ROW this lamp
   * has refused everything it was offered, and until when it stands down.
   *
   * `retestAt: null` means still counting; a number means standing down until
   * then. One map rather than two because the two states are one lamp's
   * progress through one decision, and splitting them is how they drift.
   *
   * In memory, like `preStageDeclines` and for the same reason — the fact costs
   * three writes to re-derive and can go stale invisibly. See
   * PRE_STAGE_DECLINED_PERIODS_BEFORE_BACKOFF for the measurement that put it
   * here.
   */
  private readonly preStageBackoff = new Map<string, { periods: number; retestAt: number | null }>();

  /**
   * Pre-stage probes, keyed BY DEVICE and carrying the write generation that
   * started each one.
   *
   * A flat Set could not be reached by device, so a probe could not be
   * cancelled by a newer write or by the light leaving the plan — and a probe
   * that fires late disables pre-staging for the whole device, PERSISTED. The
   * generation is what makes the verdict correlated rather than circumstantial:
   * an old probe must not blame our write for a lamp that a newer write, or a
   * person, switched on.
   */
  private readonly probes = new Map<string, { timer: unknown; generation: number }>();
  /**
   * Monotonic per device; bumped on every write that could start a probe.
   *
   * Deliberately NOT dropped when a target leaves, unlike its five siblings
   * above — and the asymmetry is the point rather than an oversight.
   *
   * The others are caches of what a lamp was last told; stale ones must go or a
   * rejoining light is gated against a write from a plan it is no longer in.
   * This is a monotonic counter a deferred probe compares itself against. Drop
   * it and the count restarts at 1 for a light that leaves and rejoins, so a
   * probe still in flight from the first spell matches the second and acts on
   * an answer to a question nobody asked. Keeping one small number per device
   * ever targeted is the cheaper half of that trade; `stop()` clears it.
   */
  private readonly writeGeneration = new Map<string, number>();

  /** The local day `sunCache` was computed for; -1 until the first ask. */
  private sunDay = -1;
  private sunCache: AnchorContext = {};

  /** The target set this runtime is built against. See the controller's. */
  private snapshot: TargetSnapshot | null = null;

  constructor(
    readonly controllerId: string,
    private plan: CircadianPlan,
    private readonly deps: CircadianRuntimeDeps,
  ) {
    // Both in the constructor BODY, not in field initialisers: a field
    // initialiser runs before the parameter property `deps` is assigned, so
    // `withDefaults(this.deps)` there silently resolved to real timers and every
    // injected clock was ignored. `visible` would fail the same way, silently.
    this.visible = new VisibleState((state, detail) => deps.onStateChange(state, detail));
    this.timers = withDefaults({
      ...deps.timers,
      ...(deps.setTimeout ? { setTimeout: deps.setTimeout } : {}),
      ...(deps.clearTimeout ? { clearTimeout: deps.clearTimeout } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    });
    this.adapter = new LightTargetAdapter(deps.api, this.cache, deps.log, this.timers);
    if (deps.onWriteResult) this.adapter.setWriteSink(entry => deps.onWriteResult?.({ ...entry, controllerId: this.controllerId }));
    this.resolver = new TargetResolver(deps.catalog);
  }

  get currentState(): ControllerState { return this.visible.current; }
  /** The reason for that state, so the device layer can report it verbatim. */
  get currentDetail(): StateDetail | undefined { return this.visible.currentDetail; }
  get currentPlan(): CircadianPlan { return this.plan; }

  /**
   * What the curve wants, for the device's own capability rows — and so for the
   * Flow tags Homey makes of them (platform §18).
   *
   * One board for both device types this runtime serves. A circadian light
   * declares no colour capability and a Colour Curve Light does, and the device
   * layer drops a value for a capability its device does not carry — so the
   * runtime publishes the same three either way rather than branching on `kind`
   * and giving the two types two things to keep in step.
   */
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
   * Publish where the curve is, whatever else this pass decides to do.
   *
   * Called at the TOP of `applyNow` rather than at the end, because every
   * interesting early return is above the writes: a paused device, a curve with
   * no points, a device whose lights are all overridden. What the curve says is
   * true in all of those, and a paused device that stopped answering "what would
   * you do" would silently break a Flow that borrows its colour — the capability
   * is titled "now", not "last written".
   */
  private publishValues(): void {
    const value = this.currentValue();
    const brightness = this.plan.adjustBrightness && value?.brightness !== undefined
      ? value.brightness
      : null;

    this.values.set({
      [VALUE_CAPABILITIES.brightness]: brightness,
      [VALUE_CAPABILITIES.temperature]: value ? value.warmth : null,
      [VALUE_CAPABILITIES.colour]: value?.colorLabelKeys?.length
        ? { keys: value.colorLabelKeys }
        : null,
    });
  }

  /**
   * One resolved set of timers, filled in by `withDefaults`.
   *
   * The public options stay piecemeal — `setTimeout`, `clearTimeout`, `now` as
   * separate fields — because every test stubs one or two of them and
   * `test/support/fake-timers.ts` is deliberately compatible with that shape.
   * What is shared is the FALLBACK: four classes each had their own
   * `deps.setTimeout ? ... : setTimeout(...)` line, and they had already drifted
   * on how they cast the handle.
   */
  private timers!: Timers;

  private now(): number {
    return this.timers.now();
  }

  private setTimer(fn: () => void, ms: number): unknown {
    return this.timers.setTimeout(fn, ms);
  }

  private clearTimer(handle: unknown): void {
    this.timers.clearTimeout(handle);
  }

  /**
   * The last colour written per device, for `colorHasMoved`.
   *
   * Separate from `lastWritten`, which holds warmth and brightness: a lamp is
   * written to on ONE of the two axes, never both, so folding them into one
   * record would mean a lamp that switched from temperature to colour comparing
   * a hue against a colour temperature.
   */
  private readonly lastColorWritten = new Map<string, { hue: number; saturation: number }>();

  async start(): Promise<void> {
    return this.lifetime.start(async current => {
      this.adapter.resume();
      await this.buildRuntime(current);
      if (!current()) return;
      await this.assessHealth();
      if (!current()) return;
      // Not deferred to the first tick: a restart at 21:00 must correct the room
      // now, not in up to a minute's time.
      await this.applyNow('start');
      if (!current()) return;
    });
  }

  /** Targets, cache, queue and subscriptions — no health, no writes. */
  async startIdle(): Promise<void> {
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
      // The runtime's own timers, as everything else here runs on: a queue on
      // the real clock under a faked runtime hid every rate-limited write from
      // the tests, and left stop()'s timer clearing unprovable.
      setTimeout: this.timers.setTimeout,
      clearTimeout: this.timers.clearTimeout,
      now: this.timers.now,
      onError: (deviceId, capability, error) =>
        this.deps.log(`Write failed on ${deviceId}/${capability}:`, messageOf(error)),
    }, (deviceId, capability, value, options) =>
      this.adapter.write(deviceId, capability, value, {
        ...options,
        eligible: () => current() && this.targetIds.includes(deviceId)
          && (options?.eligible?.() ?? true)
          && (capability !== 'dim' || this.cache.state(deviceId).actualOn === true),
      }));

    // Once, here. The tick deliberately does NOT refresh: live values arrive over
    // the subscriptions below, and re-reading every target every minute would put
    // a round trip per light per minute into an app that otherwise only talks to
    // Homey when something happens. (The schedule runtime does refresh before it
    // acts — it fires twice a day, off a cache that may be hours stale.)
    await this.subscribeAll({ prime: true });
    if (!current()) return;
  }

  /**
   * The capabilities this runtime actually subscribes to, which is fewer than
   * the lamp has and fewer than the boot snapshot seeds.
   *
   * Its own method because `diagnostics()` needs the same answer. `resolveSnapshot`
   * seeds every capability in `WATCHED_CAPABILITIES`, `dim` and `light_saturation`
   * included, but this runtime only subscribes to what it plans from — so an
   * unsubscribed field in the cache keeps the value it had at boot and never moves
   * again. Reported verbatim, that is a number contradicting the rest of the
   * report: measured on the reference Homey, five lamps drawn as `dim: 0` while
   * on, 22.7 hours after the snapshot that said so, with the Room-sensing Light
   * pointed at the same five reading 0.03. Diagnostics is the field's only
   * audience, so a stale one is all cost.
   */
  private watchedCapabilities(): Capability[] {
    const capabilities: Capability[] = ['onoff', 'light_temperature'];
    if (this.plan.adjustBrightness) capabilities.push('dim');
    /**
     * Hue too, wherever the curve carries a colour.
     *
     * Subscribed for ONE reason: the override check. "An external colour change
     * stands the device down for that light" is the promise (platform §12), and
     * a lamp sitting in a coloured segment is one whose colour a person changes
     * on the hue axis, not the temperature axis — so without this, taking such a
     * lamp over by hand went unnoticed and the next tick took it back.
     *
     * Only when a point actually declares a colour: subscribing every target to
     * a capability the plan never writes is a callback per lamp per change for
     * nothing.
     */
    if (this.plan.points.some(point => point.color !== undefined)) {
      capabilities.push('light_hue');
    }
    return capabilities;
  }

  private async subscribeAll(options: { prime?: boolean } = {}): Promise<void> {
    /**
     * Nothing to watch on a device that writes to no lamp.
     *
     * The subscriptions exist for two things — the switched-on pass and the
     * override check — and a publish-only device has neither. Left in place they
     * are worse than idle: `noteOverride` records an override for any report it
     * has no write of ours to compare with, so every hand on every lamp would be
     * filed as somebody taking the lamp over from a device that never had it.
     * The one-time refresh in `buildRuntime` stays, so a preview still knows
     * which lamps are on.
     *
     * A PAUSED device is the same case. Seen on the reference Homey: both
     * Living Room devices switched off on their tiles, and every hand on every
     * lamp filed as an override with `expected: null` — all seven of the
     * diagnostics digest's "worth a look" items, and 112 of one device's 120
     * event slots. Resuming goes through `updatePlan`, which restarts the
     * runtime, so the subscriptions come back with it.
     */
    if (!this.plan.enabled || !keepsLightsUpdated(this.plan)) {
      // Not watching is not the same as not knowing: a preview still has to
      // know which lamps are on, so the one-time read stays.
      if (options.prime) await Promise.all(this.targetIds.map(id => this.adapter.refresh(id)));
      return;
    }
    // `prime`: one read per lamp seeds the cache AND makes the subscription.
    // See `LightTargetAdapter.subscribeMany`.
    await this.adapter.subscribeMany(this.targetIds, this.watchedCapabilities(),
      (id, capability, value, external) => this.onCapabilityChange(id, capability, value, external),
      options);
  }

  /**
   * A target's capability changed. `external` is the cache's verdict on whether
   * it was a real change or the echo of our own write — and because echoes
   * arrive duplicated (platform §6), it is also what makes one power-on produce
   * exactly one response rather than two.
   */
  private onCapabilityChange(
    deviceId: string,
    capability: Capability,
    value: unknown,
    external: boolean,
  ): void {
    if (!validCapabilityValue(capability, value)) {
      this.history.ignored({ at: this.now(), type: 'report_ignored', deviceId, capability, reason: 'invalid_value' });
      return;
    }
    this.deps.onEvidence?.('target_report', { controllerId: this.controllerId, deviceId, capability, value, external });
    if (!external) return;

    if (capability === 'onoff' && typeof value === 'boolean') {
      this.history.events.add({ at: this.now(), type: 'power', deviceId, value });
    }

    if (capability === 'onoff') {
      if (value === false) this.scheduler?.cancelTarget(deviceId);
      const cleared = this.overrides.get(deviceId);
      if (cleared !== undefined) {
        this.overrides.delete(deviceId);
        // Was that "override" this lamp beginning to fade out? See
        // FADE_OUT_GRACE_MS: a dim report below what we wanted, followed by the
        // lamp's own off within the minute, is the lamp leaving rather than
        // somebody arriving. Recorded as what it was instead of as a person.
        const sinceRaised = this.now() - cleared.at;
        const fadingOut = value === false
          && cleared.capability === 'dim'
          && sinceRaised >= FADE_OUT_MIN_MS
          && sinceRaised < FADE_OUT_GRACE_MS
          && cleared.expected !== null
          && cleared.value < cleared.expected;
        if (fadingOut) this.fadeOuts.set(deviceId, (this.fadeOuts.get(deviceId) ?? 0) + 1);
        this.history.events.add({
          at: this.now(), type: 'override_cleared', deviceId,
          reason: fadingOut ? 'power_fade_out' : 'power_changed',
        });
        this.deps.log(fadingOut
          ? `${deviceId} was switching off, not overridden; circadian control resumes`
          : `${deviceId} was power-cycled; circadian control resumes`);
      }

      if (value === true) {
        this.rearmPreStage(deviceId);

        // The whole point of the feature. Forced past the "has the curve moved"
        // gate: the lamp has just restored whatever colour it was last at, so
        // what we wrote an hour ago says nothing about what it is showing now.
        fireAndForget(
          this.applyNow('switched on', { deviceIds: [deviceId], force: true }),
          this.deps.log,
          `Circadian apply on power-on for ${deviceId}`,
        );
      } else {
        // Off: forget what we wrote, for the same reason. The colour too — a lamp
        // restores whatever it was last showing, which our record no longer
        // describes.
        this.lastWritten.delete(deviceId);
        this.lastColorWritten.delete(deviceId);
      }
      return;
    }

    /**
     * A `dim` of 0 is a lamp going off, never a person overriding us.
     *
     * `lamp_off` alone was not enough, because it reads `actualOn` and that only
     * moves when the `onoff` report itself lands. Measured over 3.83 days on the
     * reference Homey: this integration reports `dim 0` a median of 29.9 SECONDS
     * before the matching `onoff: false` (232 pairs, min 29.2 s). For that whole
     * window the cache still believes the lamp is on, the power-settling window
     * has not opened, and the report walks straight into `noteOverride` — 296 of
     * the 327 overrides in that recording were this and nothing else.
     *
     * Each one put a false "overridden" badge on the device for half a minute
     * and, worse, flooded the 120-entry event log, evicting the real control
     * history that makes a genuine fault diagnosable. Had one `onoff` report
     * gone missing it would have been permanent.
     *
     * The value test needs no clock and no ordering. Neither runtime can write
     * 0: `MINIMUM_BRIGHTNESS` is one hundredth and `litDim()` guarantees a
     * positive brightness is never written as darkness, so a reported 0 is
     * always the lamp's own. And a person dragging a dimmer to zero turns the
     * lamp OFF, which arrives as `onoff` and clears any override anyway — so
     * reading it as "off" rather than "overridden" loses nothing and is what
     * actually happened.
     *
     * Still recorded as `report_ignored`, under its own reason, so the evidence
     * shows the report rather than swallowing it.
     *
     * **`lamp_off` is for EVERY capability, not only `dim`.** A report on a lamp
     * that is off can never be a useful override: either edge of `onoff` clears
     * one, so whatever it protects is thrown away the moment the lamp comes on —
     * and until then it keeps that lamp out of pre-staging, badges the device,
     * and costs a slot in the event log. What DOES report a colour on an off lamp
     * is a colour sent to it while off, and in this app that is pre-staging:
     * another Lightkeeper device doing it to lamps they share, or "Test my
     * lights" on a review screen. Measured on the reference Homey, 23 September
     * 2026: one house-wide test left the household's own Office curve with three
     * of its spots "overridden" at `light_hue` 0.1, within 200 ms of each other —
     * and the same test run from Repair does it to the very device being
     * repaired. This used to apply to `dim` alone, which is the one axis nothing
     * ever writes to an off lamp.
     */
    const lampOff = this.cache.state(deviceId).actualOn !== true;
    const ignored = capability === 'dim' && value === 0
      ? 'dim_zero'
      : lampOff
        ? 'lamp_off'
        : this.cache.overrideSuppression(deviceId, capability, value);
    if (ignored) {
      this.history.ignored({ at: this.now(), type: 'report_ignored', deviceId, capability,
        ...(typeof value === 'number' ? { value } : {}), reason: ignored });
      return;
    }

    if (capability === 'light_temperature') this.noteOverride(deviceId, 'warmth', value);
    if (capability === 'dim' && this.plan.adjustBrightness) this.noteOverride(deviceId, 'brightness', value);
    if (capability === 'light_hue') this.noteColorOverride(deviceId, value);
  }

  /**
   * Somebody changed a lamp's COLOUR by hand.
   *
   * The same rule as `noteOverride` and for the same reason — over a tolerance,
   * outside the settle window after our own write, cleared by either edge of
   * `onoff` — but compared against `lastColorWritten` and on the hue wheel,
   * where the distance from 0.99 to 0.01 is small rather than large.
   *
   * Only reached where the curve actually declares a colour: `subscribeAll` does
   * not subscribe to hue otherwise.
   */
  private noteColorOverride(deviceId: string, value: unknown): void {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return;
    const reported = value;

    const last = this.lastWritten.get(deviceId);
    // The settle window is shared with the temperature path: it is about how
    // long ago WE touched this lamp, not about which axis we touched.
    if (last && this.now() - last.at < OVERRIDE_SETTLE_MS) return;

    const ours = this.lastColorWritten.get(deviceId);
    if (ours) {
      let delta = Math.abs(reported - ours.hue);
      if (delta > 0.5) delta = 1 - delta;
      if (withinOverrideTolerance(delta)) return;
    }

    const raised = noteOverrideReport(this.overrides, this.history, deviceId, {
      capability: 'light_hue', value: reported, expected: ours?.hue ?? null,
    }, this.now());
    if (raised) {
      this.deps.log(
        `${deviceId}'s colour was changed externally (hue ${reported}); circadian will leave it `
        + 'alone until it is switched off and on again, or for four hours',
      );
    }
  }

  /**
   * Drop overrides that have outlived `OVERRIDE_EXPIRY_MS`, and say so.
   *
   * Lazy rather than timed, deliberately. The 60 s tick already calls this by
   * way of `applyNow`, so a whole timer would buy nothing but a second thing to
   * stop on teardown — and reading the clock at the two points that ASK about
   * overrides keeps the rule testable through the injected `now()` instead of
   * through real elapsed time.
   *
   * `diagnostics()` calls it too, so the settings page and the device tile can
   * never show a lamp as overridden after control has in fact resumed.
   *
   * Forgetting what we last wrote is half the fix rather than tidiness. While
   * the override stood, somebody (or the lamp itself) moved it, and our record
   * still describes the value we last landed — so the no-op filter would look
   * at an unchanged plan, see an unchanged intended value, and write nothing at
   * all. The override would lapse and the lamp would stay exactly where it was
   * put, which is the same silence one layer down. Dropped for the same reason
   * the power-off path drops it: what we sent an hour ago no longer describes
   * this lamp. The next pass re-seeds from its real level and slews back.
   */
  private expireOverrides(): void {
    expireOverrides(this.overrides, this.history, this.now(), deviceId => {
      this.lastWritten.delete(deviceId);
      this.lastColorWritten.delete(deviceId);
      this.deps.log(`${deviceId}'s manual override has lapsed; circadian control resumes`);
    });
  }

  /** Somebody changed this light's colour or level by hand. Stand down for it. */
  private noteOverride(deviceId: string, field: 'warmth' | 'brightness', value: unknown): void {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return;
    const reported = value;

    const last = this.lastWritten.get(deviceId);
    if (last) {
      // Still settling from our own write, or within the rounding a bridge is
      // entitled to apply to it.
      if (this.now() - last.at < OVERRIDE_SETTLE_MS) return;
      const ours = last[field];
      if (ours !== undefined && withinOverrideTolerance(reported - ours)) return;
    }

    const raised = noteOverrideReport(this.overrides, this.history, deviceId, {
      capability: field === 'warmth' ? 'light_temperature' : 'dim',
      value: reported,
      expected: last?.[field] ?? null,
    }, this.now());
    if (raised) {
      this.deps.log(
        `${deviceId} was changed externally (${field} ${reported}); circadian will leave it alone `
        + 'until it is switched off and on again, or for four hours',
      );
    }
  }

  /** Once a minute, from the manager's single shared timer. */
  async tick(): Promise<void> {
    await this.applyNow('tick');
    // See `assessedInputs`: this is the only thing that can notice a lamp that
    // has stopped accepting writes.
    await this.reassessIfInputsMoved();
  }

  /**
   * Write everything outstanding now rather than when the queue's rate limit
   * next allows it.
   *
   * The queue holds a second write to the same light for 200 ms, which is right
   * for a dial being turned and wrong for "press this button and watch": without
   * this, the pairing screen's preview reports writes that have not been
   * attempted yet.
   */
  async drain(): Promise<void> {
    await this.scheduler?.drain();
  }

  /** Where the curve is right now, in the Homey's own timezone. */
  currentValue(): CurveValue | null {
    if (this.plan.points.length === 0) return null;
    const resolved = localNowResolved(this.deps.timezone(), this.now());
    if (!resolved.resolved) return null;
    const minute = resolved.clock.minutesOfDay;
    // A circadian light is evaluated from its zones, not from the three centre
    // points `resolvedPoints` reads back for diagnostics — those would put each
    // change halfway between two centres rather than at the boundary.
    const zones = this.plan.zones;
    return zones !== undefined
      ? zoneValueAt(zones, this.sunContext(), this.plan.adjustBrightness, this.plan.transition, minute)
      : valueAt(this.plan.points, minute, {}, this.plan.transition);
  }

  /**
   * The plan's points, re-derived from its zones against TODAY's sun.
   *
   * A Colour Curve Light owns its points outright and this returns them untouched, for
   * nothing — not even an allocation. A circadian light stores three zones and
   * two sun-anchored boundaries instead, and those have to be resolved against
   * the sunrise happening today rather than the one that was happening when the
   * device was registered: sunrise moves four minutes a day around an equinox,
   * so a snapshot taken in March is an hour out by June.
   *
   * Called on every tick, and cheap — `sunContext` memoises the day's solar
   * arithmetic and `zonePoints` is three object literals.
   */
  private resolvedPoints(): CircadianPoint[] {
    const zones = this.plan.zones;
    if (zones === undefined) return this.plan.points;
    return zonePoints(zones, this.sunContext(), this.plan.adjustBrightness);
  }

  /**
   * `sunAnchorContext`, memoised per day, because `resolvedPoints` is reached
   * several times per tick — the value, the next point, the diagnostics — and
   * the NOAA sequence has no business running three times a minute for an
   * answer that changes once a day.
   *
   * The LOCAL day — local midnight, in epoch minutes. It was the UTC day, which
   * rolls over at 02:00 in Copenhagen and at 14:00 in Honolulu, so a morning
   * boundary could be resolved against yesterday's sunrise. Keying on the local
   * day is only half of that: the first ask after local midnight is still
   * yesterday in UTC east of Greenwich, which is why `sunAnchorContext` reads
   * the sun at local noon rather than at the instant it is handed.
   */
  private sunContext(): AnchorContext {
    const now = this.now();
    const timezone = this.deps.timezone();
    const day = Math.floor(now / 60_000) - localNow(timezone, now).minutesOfDay;
    if (this.sunDay === day) return this.sunCache;

    this.sunDay = day;
    this.sunCache = sunAnchorContext(this.deps.location?.(), timezone, now);
    return this.sunCache;
  }

  /**
   * Bring the lights to where the curve says they should be.
   *
   * `force` skips the "has it moved enough to be worth a write" gate and the
   * override check; it is for the moment a light comes on and for the pairing
   * screen's preview, where the user has explicitly asked for a change they can see.
   *
   * `waitForResults` is what a "try it now" needs and what a tick must never
   * do: hold the call open until the queue has drained and every command in
   * the batch has come back, so the count reported is lamps that ACCEPTED the
   * write rather than commands that were planned.
   *
   * It is an explicit option rather than a sniff at `reason` — which is what
   * it was first written as, `reason === 'preview'`. A reason string is for
   * the log and for diagnostics; making the control flow depend on its exact
   * spelling means any caller that logs a different word silently loses the
   * wait, and any caller that happens to log 'preview' silently gains it.
   * The second half is not hypothetical: `runtime-lifecycle-safety.test.ts`
   * drove a power-off through a preview and deadlocked, because the wait was
   * on and the test held the write's own device handle.
   */
  async applyNow(
    reason: string,
    options: { deviceIds?: string[]; force?: boolean; waitForResults?: boolean; preview?: boolean } = {},
  ): Promise<{ writes: number; skipped: number }> {
    this.publishValues();

    if (!this.plan.enabled) return this.noteNothingToDo(reason, 'the plan is switched off');
    /**
     * A device that only PUBLISHES stops here, after the values are out and
     * before anything is planned (see lib/runtime/writes-lights.ts).
     *
     * `preview` is the one way past, and it is a separate option rather than
     * `force` because the runtime's own switched-on pass is forced too. A
     * preview is a person pressing "Try it" on the lamps they picked; a button
     * that did nothing there would read as the curve being broken.
     */
    if (!options.preview && !keepsLightsUpdated(this.plan)) {
      return this.noteNothingToDo(reason, 'this device only publishes its values');
    }
    if (this.plan.points.length === 0) return this.noteNothingToDo(reason, 'the curve has no points');

    const value = this.currentValue();
    if (!value) return this.noteNothingToDo(reason, 'the curve holds no value at this minute');

    const candidates = options.deviceIds ?? this.targetIds;
    if (candidates.length === 0) return this.noteNothingToDo(reason, 'no lights are selected');

    this.expireOverrides();

    let skipped = 0;
    const excluded = new Map<string, TargetDecision['status']>();
    const eligible: string[] = [];
    const lit: string[] = [];

    for (const deviceId of candidates) {
      if (!options.force && this.overrides.has(deviceId)) {
        excluded.set(deviceId, 'overridden');
        skipped += 1;
        continue;
      }

      // Homey refuses the write itself; see isUnavailable(). Forced or not.
      if (isUnavailable(this.snapshot, deviceId)) {
        excluded.set(deviceId, 'unavailable');
        skipped += 1;
        continue;
      }

      const isOn = this.cache.state(deviceId).actualOn === true;
      if (isOn) lit.push(deviceId);

      // A light that is off is only worth writing to when the user chose to keep
      // lights updated even while off AND this lamp passed the test — and even then
      // only its colour; see the brightness leg below.
      if (!isOn && !preStagesLamp(this.plan, deviceId)) {
        excluded.set(deviceId, 'off');
        skipped += 1;
        continue;
      }

      /**
       * And not worth writing to at all once it has refused, three ticks
       * running, to take a colour while off.
       *
       * Note what this is NOT: it is not `disablePreStage()` — it does not
       * persist, and the lamp stays in `preStageLights` — so every
       * other target goes on being pre-staged, because the refusal is measured
       * to be a property of the lamp rather than of the integration. The lamp
       * is offered a colour again the moment it is switched on (see
       * onCapabilityChange), so an off-period costs three futile writes rather
       * than one a minute all night.
       */
      if (!isOn && this.preStageRefused(deviceId)) {
        excluded.set(deviceId, 'prestage_declined');
        skipped += 1;
        continue;
      }
      eligible.push(deviceId);
    }

    const current = this.lifetime.current();
    const writes = this.planWrites(value, eligible, lit, options.force === true);

    if (!this.scheduler) {
      // Recorded rather than swallowed: writes counted against a queue that does
      // not exist looks exactly like a working app with no effect.
      this.deps.log('No scheduler: the circadian runtime is not started, so writes were dropped');
      return this.noteNothingToDo(reason, 'the runtime is not started, so writes were dropped', skipped);
    }

    const action: CircadianAction = {
      at: this.now(), reason, writes: writes.length, skipped,
      warmth: value.warmth,
      ...(value.brightness !== undefined ? { brightness: value.brightness } : {}),
      // Beside the warmth, never instead of it: the two describe the two legs of
      // one pass, and which leg a given lamp took is `canColor` on that target.
      ...(value.color !== undefined ? { color: value.color } : {}),
      ...(value.colorLabelKeys !== undefined ? { colorLabelKeys: value.colorLabelKeys } : {}),
      targets: this.history.decisions(candidates, excluded, writes),
    };

    let awaitedCompletion: Promise<WriteOutcome[]> | undefined;
    if (writes.length > 0) {
      /**
       * Which lights this batch is PRE-STAGING: off now, and being sent a
       * colour. Captured before dispatch, because by the time the outcomes
       * arrive the lamp may well be on — which is the entire question the
       * probe exists to answer.
       *
       * A generation per device, bumped here, is what correlates a probe to
       * the write that started it: a probe cannot survive a newer write and
       * then blame it (see verifyStayedOff).
       */
      const preStaged = new Map<string, number>();
      for (const write of writes) {
        // Only the COLOUR of an off light can be a pre-stage write; brightness
        // is never sent to one (platform §12). Both colour axes count — see
        // PRE_STAGE_CAPABILITIES.
        if (!PRE_STAGE_CAPABILITIES.includes(write.capability)) continue;
        if (this.cache.state(write.deviceId).actualOn === true) continue;
        const generation = (this.writeGeneration.get(write.deviceId) ?? 0) + 1;
        this.writeGeneration.set(write.deviceId, generation);
        preStaged.set(write.deviceId, generation);
      }

      /**
       * MARKED wider than ARMED, and the two loops must not be merged.
       *
       * Arming is one probe per batch, so it filters on PRE_STAGE_CAPABILITIES
       * — `light_hue` only on the colour leg, because mode and saturation ride
       * with it. Marking has a different job: it tells the adapter which write
       * failures are evidence of nothing (see `noteWriteHealth`), and a colour
       * batch's `light_saturation` failure counts against a lamp's health
       * exactly as its hue failure does. Marking only what arms a probe left
       * the bug alive at two-thirds speed.
       */
      for (const write of writes) {
        if (preStaged.has(write.deviceId)) write.preStage = true;
      }

      const { batchId, completion } = this.scheduler.submit(writes);
      if (options.waitForResults === true) awaitedCompletion = completion;
      action.batchId = batchId;

      /**
       * Bookkeeping moves behind the completion, and so does the probe.
       *
       * `lastWritten` used to be recorded the moment the batch was submitted,
       * so a write the scheduler coalesced away — or one that failed — was
       * recorded as done, and the "has the curve moved far enough" gate then
       * suppressed every retry. The lamp stayed at the colour it was.
       *
       * The probe used to start on the same optimism, which is worse: it
       * decides whether to DISABLE pre-staging for the whole device, and
       * persists that. Starting its 5 s window before the write had left meant
       * the window could close before the lamp had even been asked.
       */
      fireAndForget(completion.then(outcomes => {
        action.completedAt = this.now();
        action.outcomes = outcomes;
          this.deps.onEvidence?.('control_completion', { controllerId: this.controllerId, batchId: action.batchId, at: action.completedAt, outcomes });
        if (!current()) return;
        this.noteOutcomes(outcomes);
        for (const outcome of outcomes) {
          if (!this.targetIds.includes(outcome.deviceId)) continue;
          // The same allowlist as the arming loop above. Widening only one of
          // the two leaves the other filtering every hue outcome out, and the
          // probe still never arms. It is also what makes a decline count ONCE
          // per tick: a colour batch carries mode and saturation too, and three
          // would then mean one minute rather than three.
          if (!PRE_STAGE_CAPABILITIES.includes(outcome.capability)) continue;
          const generation = preStaged.get(outcome.deviceId);
          if (generation === undefined) continue;

          if (outcome.status === 'succeeded') {
            // It took the colour, so whatever it refused before is history —
            // both halves of it. Leaving the outer count would stand a lamp down
            // tomorrow on the strength of periods it has just disproved.
            this.preStageDeclines.delete(outcome.deviceId);
            this.preStageBackoff.delete(outcome.deviceId);
            this.verifyStayedOff(outcome.deviceId, generation);
            continue;
          }

          // `failed` and nothing else: `coalesced` means a newer write owns the
          // capability, `dropped_capacity` and `cancelled` mean we never asked.
          // None of the three is the lamp saying no — the same rule
          // noteOutcomes() lives by, in the other direction.
          if (outcome.status !== 'failed') continue;
          this.noteDecline(outcome.deviceId, outcome.error);
        }
      }), this.deps.log, 'Circadian write bookkeeping');
    }

    this.lastAction = action;
    this.history.action(action);

    if (awaitedCompletion) {
      await this.scheduler.drain();
      return { writes: acceptedTargets(await awaitedCompletion), skipped };
    }
    return { writes: writes.length, skipped };
  }

  /**
   * Record a pass that stopped before it planned anything, and why.
   *
   * Every one of these paths used to `return` and leave `lastAction` alone, so a
   * plan switched off an hour ago reported the last pass that did something and
   * looked like a runtime that had stopped ticking. Same shape as a real action
   * with `writes: 0`, plus the sentence — see CircadianAction.detail.
   */
  private noteNothingToDo(
    reason: string,
    detail: string,
    skipped = 0,
  ): { writes: number; skipped: number } {
    this.lastAction = { at: this.now(), reason, detail, writes: 0, skipped,
      targets: this.targetIds.map(deviceId => ({ deviceId, status: 'inactive', commands: 0 })),
    };
    this.history.action(this.lastAction);
    return { writes: 0, skipped };
  }

  /**
   * Colour for everything eligible; brightness only for lights that are already
   * on.
   *
   * That asymmetry is not fussiness. A `dim` write to an off lamp turns it on —
   * measured on Hue, and the reason `impliesOn` exists in the planner — so
   * pre-staging brightness would switch a household's lights on one at a time
   * through the night. Pre-staging is a colour-only idea.
   */
  private planWrites(
    value: CurveValue,
    eligible: string[],
    lit: string[],
    force: boolean,
  ): PlannedWrite[] {
    const planned: PlannedWrite[] = [];

    if (eligible.length > 0) {
      /**
       * Colour and colour temperature are the SAME leg, split by what each lamp
       * can do.
       *
       * A curve point may declare a palette colour instead of a temperature. A
       * lamp that can take one gets hue and saturation; a lamp that cannot gets
       * the point's `warmth` as a colour temperature, which is why `warmth`
       * stays required even on a coloured point (see CircadianPoint.color). The
       * curve's shape therefore does not depend on which of the household's
       * lamps happen to do colour — which is the whole reason the split is here
       * and not in the plan.
       */
      const colorCapable = value.color
        ? eligible.filter(id => this.cache.supports(id, 'light_hue'))
        : [];
      const temperatureOnly = eligible.filter(id => !colorCapable.includes(id));

      if (value.color && colorCapable.length > 0) {
        const color = planIntent(
          { type: 'color_absolute', hue: value.color.hue, saturation: value.color.saturation },
          colorCapable, this.cache, DEFAULT_BEHAVIOR,
        );
        const wanted = color.writes.filter(write =>
          force || this.colorHasMoved(write.deviceId, value.color!));
        planned.push(...wanted);
      }

      if (temperatureOnly.length > 0) {
        const temperature = planIntent(
          { type: 'temperature_absolute', value: value.warmth },
          temperatureOnly, this.cache, DEFAULT_BEHAVIOR,
        );
        /**
         * The deadband is decided per DEVICE, then applied to every write that
         * device is owed — exactly as the colour leg above decides once from
         * `value.color` and lets mode, hue and saturation stand or fall
         * together.
         *
         * It cannot be decided per write, because `planTemperature` returns TWO
         * writes per lamp and the first is `light_mode: 'temperature'`. Filtered
         * one at a time, `hasMoved` was handed the string `'temperature'` as the
         * value, `Math.abs('temperature' - previous)` is `NaN`, and `NaN >= step`
         * is false — so the mode write was dropped whenever a warmth had ever
         * been written to that lamp. The temperature then went to a lamp still
         * in colour mode, which platform §6 measured is refused on a lamp that
         * gates: a Colour Curve Light with one coloured point and one temperature point
         * came back round to white and stayed the colour it was.
         *
         * Gating lamps are RARE — one in roughly thirty-six across three probe
         * runs on one integration — which is the argument for this filter
         * rather than against it. The mode write costs one ack on the other
         * thirty-five and is the difference between working and silently doing
         * nothing on the one, and §6 measured that the mode cannot be read back
         * to find out which kind a lamp is.
         *
         * Nor can the mode write simply be exempted from the filter: it would
         * then go out on every tick for the whole life of a flat segment.
         */
        for (const deviceId of temperatureOnly) {
          const mine = temperature.writes.filter(write => write.deviceId === deviceId);
          // planIntent has already clamped and quantised against each target's OWN
          // capability options, so this compares the value that would actually be
          // sent — not the curve's idea of it.
          const temperatureWrite = mine.find(write => write.capability === 'light_temperature');
          if (temperatureWrite === undefined) continue;
          if (force || this.hasMoved(deviceId, 'warmth', temperatureWrite.value as number)) {
            planned.push(...mine);
          }
        }
      }
    }

    if (this.plan.adjustBrightness && value.brightness !== undefined && lit.length > 0) {
      const brightness = planIntent(
        // Stored as Homey's own `dim` (`MINIMUM_BRIGHTNESS`): 40% here is 40%
        // in Homey's slider.
        { type: 'brightness_absolute', value: value.brightness },
        // `lit` is already a subset of `eligible`: the override check runs before
        // either list is built.
        lit, this.cache, DEFAULT_BEHAVIOR,
      );
      planned.push(...brightness.writes.filter(write =>
        force || this.hasMoved(write.deviceId, 'brightness', write.value as number)));
    }

    return planned;
  }

  /**
   * Has the colour moved enough to be worth a write?
   *
   * A separate gate from `hasMoved` because there is nothing to compare against
   * per-lamp: `homey-lib` gives `light_hue` no `decimals`, so unlike
   * `light_temperature` there is no declared resolution below which a write is
   * provably a no-op. So this is a fixed threshold, finer than the eye and
   * coarser than the tick — see COLOR_STEP for how it was sized against the
   * blend, which is the thing that decides how far a colour travels in an hour.
   *
   * Hue is compared the SHORT way round the wheel: 0.99 to 0.01 is a small
   * change, not a large one. That is a fact about the wheel rather than about
   * the blend — `mixColors` no longer moves along it (it crosses the disc), but
   * two hues either side of the wrap are still near neighbours, and a deadband
   * that read that as a near-full turn would fire on every tick through it.
   */
  private colorHasMoved(deviceId: string, next: { hue: number; saturation: number }): boolean {
    const last = this.lastColorWritten.get(deviceId);
    if (!last) return true;

    let hueDelta = Math.abs(next.hue - last.hue);
    if (hueDelta > 0.5) hueDelta = 1 - hueDelta;

    return hueDelta >= COLOR_STEP || Math.abs(next.saturation - last.saturation) >= COLOR_STEP;
  }

  /**
   * Has the curve moved far enough since our last write to this light to be
   * worth another one?
   *
   * The gate that keeps a once-a-minute tick from becoming a once-a-minute write:
   * across the steepest default segment the curve moves about 0.003 a minute, and
   * `light_temperature` reports `decimals: 2`, so anything finer is a no-op at the
   * lamp (platform §6). In practice this is one write per light every few
   * minutes.
   */
  private hasMoved(deviceId: string, field: 'warmth' | 'brightness', next: number): boolean {
    const last = this.lastWritten.get(deviceId);
    const previous = last?.[field];
    if (previous === undefined) return true;
    return Math.abs(next - previous) >= this.stepFor(deviceId, field);
  }

  /**
   * The deadband for one field on one lamp.
   *
   * 0.01 where the lamp declares no resolution: this gate needs SOME threshold
   * to compare against, unlike the intent planner, which reads the same
   * primitive and treats "no declared resolution" as "nothing is being rounded
   * away". See `stepFromDecimals`.
   */
  private stepFor(deviceId: string, field: 'warmth' | 'brightness'): number {
    const capabilities = this.cache.capabilitiesOf(deviceId);
    const options = field === 'warmth' ? capabilities?.light_temperature : capabilities?.dim;
    return stepFromDecimals(options?.decimals) ?? 0.01;
  }

  /**
   * Record what actually LANDED, from the batch's outcomes.
   *
   * `lastWritten` is what the "has the curve moved far enough to be worth a
   * write" gate compares against, so recording a value that never reached the
   * lamp tells the gate the lamp is already where it needs to be — and the
   * next tick, and every tick after it, agrees. A coalesced-away write is the
   * quiet version of the same thing: a newer batch owns that capability, and
   * claiming this one landed would suppress the retry that batch IS.
   *
   * So only `succeeded` counts. `failed`, `dropped_capacity` and `cancelled`
   * all leave the device eligible again on the next tick, which is the whole
   * recovery mechanism this runtime has.
   */
  private noteOutcomes(outcomes: WriteOutcome[]): void {
    for (const outcome of outcomes) {
      if (outcome.status !== 'succeeded' || !this.targetIds.includes(outcome.deviceId)) continue;
      const entry = this.lastWritten.get(outcome.deviceId) ?? { at: this.now() };
      if (outcome.capability === 'light_temperature') {
        entry.warmth = outcome.value as number;
        /**
         * A temperature write VOIDS whatever colour we last recorded, because
         * it takes the lamp out of colour mode to get there: `WRITE_ORDER` puts
         * `light_mode` ahead of `light_temperature` for exactly that reason
         * (platform §6).
         *
         * Without this the record stood, and `colorHasMoved()` compared against
         * it — so when the curve came back round to a coloured segment the hue
         * write was declined as "already there" against a colour the lamp had
         * physically left. And since ONE coloured point colours the two segments
         * either side of it (platform §12), a curve with a single coloured point
         * wrote its colour once, on the first pass, and never again.
         */
        this.lastColorWritten.delete(outcome.deviceId);
      }
      if (outcome.capability === 'light_hue') {
        /**
         * The pair is committed from the two outcomes of the SAME batch, and
         * only when both succeeded.
         *
         * Recording the hue's own value alone would record half a colour, and
         * pairing it with what the plan asked for would record a saturation
         * that has not landed — a lamp that took the hue and refused the
         * saturation would then be gated against a colour it is not showing.
         * The sibling outcome is the only thing here that says what arrived.
         */
        const saturation = outcomes.find(candidate => candidate.deviceId === outcome.deviceId
          && candidate.capability === 'light_saturation');
        if (saturation?.status === 'succeeded') {
          this.lastColorWritten.set(outcome.deviceId, {
            hue: outcome.value as number, saturation: saturation.value as number,
          });
        } else {
          this.lastColorWritten.delete(outcome.deviceId);
        }
        /**
         * And the mirror of the voiding above: a colour write takes the lamp OUT
         * of temperature mode, so whatever temperature we last recorded is no
         * longer what the lamp is showing.
         *
         * Held, it told `hasMoved` the lamp was already at today's warmth — and
         * a daily curve repeats its values, so on the next pass through a
         * temperature segment the write was declined as "already there" against
         * a temperature the lamp had physically left. That is the common case,
         * not the corner.
         */
        delete entry.warmth;
      }
      if (outcome.capability === 'dim') entry.brightness = outcome.value as number;
      entry.at = this.now();
      this.lastWritten.set(outcome.deviceId, entry);
    }
  }

  /**
   * What this lamp has REPORTED, narrowed to the capabilities we listen to.
   *
   * An unwatched field would otherwise be drawn from the boot snapshot forever —
   * see `watchedCapabilities()` for the measurement. Omitted rather than nulled:
   * `LiveValues` is all-optional already, and an absent field reads as "this
   * runtime does not follow that" where a `null` would read as "the lamp has not
   * said".
   */
  private watchedValues(deviceId: string): ReturnType<TargetStateCache['reportedValues']> {
    const watched = new Set(this.watchedCapabilities());
    const reported = this.cache.reportedValues(deviceId);
    return {
      ...(watched.has('onoff') ? { onoff: reported.onoff } : {}),
      ...(watched.has('dim') ? { dim: reported.dim } : {}),
      ...(watched.has('light_temperature') ? { light_temperature: reported.light_temperature } : {}),
      ...(watched.has('light_hue') ? { light_hue: reported.light_hue } : {}),
      ...(watched.has('light_saturation') ? { light_saturation: reported.light_saturation } : {}),
    };
  }

  /**
   * Per capability, how many consecutive writes this lamp has acknowledged and
   * not acted on. Only the capabilities this device type actually writes, so a
   * reader is never left wondering why a colour count exists on a lamp that has
   * only ever been given a temperature.
   */
  private ignoredWritesFor(deviceId: string): Record<string, number> {
    return this.writeCounts(capability => this.cache.ignoredCount(deviceId, capability));
  }

  private approachingWritesFor(deviceId: string): Record<string, number> {
    return this.writeCounts(capability => this.cache.approachingCount(deviceId, capability));
  }

  /**
   * The non-zero counts across the four capabilities this device type writes.
   *
   * One walk shared by the two counters above rather than two, because they
   * differ only in which number they ask the cache for, and the capability list
   * is the thing that would drift: the day a fifth capability is written, a
   * second copy of it is a count that silently stops being reported.
   */
  private writeCounts(
    count: (capability: 'dim' | 'light_temperature' | 'light_hue' | 'light_saturation') => number,
  ): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const capability of ['dim', 'light_temperature', 'light_hue', 'light_saturation'] as const) {
      const seen = count(capability);
      if (seen > 0) counts[capability] = seen;
    }
    return counts;
  }

  /**
   * What we last sent one lamp, gathered from the two maps that hold it.
   *
   * The maps stay separate — they void each other, deliberately, and that is
   * what makes each one's presence meaningful — so joining them is the
   * projection's job rather than theirs.
   */
  private lastWrittenFor(deviceId: string): {
    at: number;
    dim?: number;
    warmth?: number;
    color?: { hue: number; saturation: number };
  } | null {
    const written = this.lastWritten.get(deviceId);
    if (!written) return null;

    const color = this.lastColorWritten.get(deviceId);
    return {
      at: written.at,
      // `brightness` in the map is the DEVICE value; `dim` is what it is.
      ...(written.brightness !== undefined ? { dim: written.brightness } : {}),
      ...(written.warmth !== undefined ? { warmth: written.warmth } : {}),
      ...(color !== undefined ? { color } : {}),
    };
  }


  /**
   * The mirror of the adapter's `verifyCameOn`: did a colour write to an off lamp
   * leave it off?
   *
   * If it did not, pre-staging is not safe on THIS LAMP, and the lamp is struck
   * off the device's `preStageLights` — persisted, so tonight's surprise is not
   * repeated tomorrow. Only that lamp: the others passed their own test, and
   * one lamp's integration is no evidence about another's. It deliberately does NOT switch the light back off: by now we
   * cannot tell our own doing from somebody walking in and hitting the switch,
   * and switching off a room a person has just lit is the worse failure of the
   * two. The pairing screen's probe DOES restore it, because there the user
   * asked for the test and is standing in front of the lamp.
   */
  private verifyStayedOff(deviceId: string, generation: number): void {
    const current = this.lifetime.current();
    // One probe per device: a newer write cancels the older one's, because the
    // older one can no longer tell us anything about a lamp the newer write
    // has since touched.
    this.cancelProbe(deviceId);

    const timer = this.setTimer(() => {
      if (!current() || !this.targetIds.includes(deviceId)) return;
      this.probes.delete(deviceId);
      // Superseded between scheduling and firing: this probe is about a write
      // that is no longer the last thing we did to this lamp.
      if ((this.writeGeneration.get(deviceId) ?? 0) !== generation) return;
      if (this.cache.state(deviceId).actualOn !== true) return;
      fireAndForget(
        this.disablePreStage(deviceId), this.deps.log, 'Turning pre-staging off for a lamp',
      );
    }, PRE_STAGE_CHECK_MS);
    this.probes.set(deviceId, { timer, generation });
  }

  /**
   * Has this lamp refused a colour while off often enough to stop being asked?
   *
   * A count rather than a flag so the reason survives in diagnostics with the
   * integration's own words, and so that clearing it is a delete rather than a
   * second piece of state to keep in step.
   */
  private preStageRefused(deviceId: string): boolean {
    // Standing down after a run of fully-declined off-periods outranks the
    // within-period streak, and is not merely a longer version of it: a lamp can
    // reach the outer bound at one decline per period, where the inner count
    // never gets near three. Reading only the inner one would let exactly that
    // lamp go on being asked forever.
    if (this.preStageBackoff.get(deviceId)?.retestAt != null) return true;
    return (this.preStageDeclines.get(deviceId)?.count ?? 0) >= PRE_STAGE_DECLINES_BEFORE_SKIP;
  }

  /**
   * A lamp came on. Decide whether it is offered a colour again next time it is
   * off, and record what that off-period proved.
   *
   * This used to be one line — clear the streak, re-test next time — and the
   * argument for it is still right as far as it goes: a replaced bulb or a
   * firmware fix has to be able to recover by itself. What it missed is that the
   * rising edge is not a rare event in every house. See
   * PRE_STAGE_DECLINED_PERIODS_BEFORE_BACKOFF.
   */
  private rearmPreStage(deviceId: string): void {
    const backoff = this.preStageBackoff.get(deviceId);

    if (backoff !== undefined && backoff.retestAt !== null) {
      // Standing down. Nothing was offered while it was off, so that off-period
      // proved nothing and must not count either way — counting it is how the
      // re-test deadline would be pushed out forever by the one thing that
      // cannot stop happening, which is the same trap `noteOverride` fell into.
      if (this.now() < backoff.retestAt) return;
      this.preStageBackoff.delete(deviceId);
      this.preStageDeclines.delete(deviceId);
      this.deps.log(`${deviceId} is due a pre-stage re-test after standing down for `
        + `${backoff.periods} off-periods, so it will be offered a colour while off again`);
      return;
    }

    /**
     * A surviving decline record means everything offered during that
     * off-period was refused: a pre-stage SUCCESS deletes it (see the batch
     * completion handler), so its presence here is the proof. An absent one
     * means the lamp took a colour, or was never offered one at all — either
     * way the run is broken and starts again from nothing.
     */
    if (!this.preStageDeclines.has(deviceId)) {
      this.preStageBackoff.delete(deviceId);
      return;
    }

    const periods = (backoff?.periods ?? 0) + 1;
    if (periods >= PRE_STAGE_DECLINED_PERIODS_BEFORE_BACKOFF) {
      this.preStageBackoff.set(deviceId, { periods, retestAt: this.now() + PRE_STAGE_RETEST_MS });
      this.deps.log(`${deviceId} has refused a colour while off for ${periods} off-periods running, `
        + 'so it will not be offered one again until it is re-tested tomorrow');
      // The inner streak is deliberately left standing, so the reason survives
      // in diagnostics with the integration's own words.
      return;
    }
    this.preStageBackoff.set(deviceId, { periods, retestAt: null });
    this.preStageDeclines.delete(deviceId);
  }

  /**
   * Record one refusal, and say so ONCE — on the tick that crosses the
   * threshold.
   *
   * Once, because the alternative is the noise this exists to stop: the
   * adapter's own per-(device, capability) rate limit on failure logging is 60
   * seconds, which is exactly the tick period, so every refusal was already
   * getting a line of its own all night.
   */
  private noteDecline(deviceId: string, reason: string): void {
    const count = (this.preStageDeclines.get(deviceId)?.count ?? 0) + 1;
    this.preStageDeclines.set(deviceId, { at: this.now(), count, reason });
    if (count !== PRE_STAGE_DECLINES_BEFORE_SKIP) return;
    this.deps.log(`${deviceId} refused a colour while off ${count} times running, so it will not `
      + `be pre-staged again until it is switched on: ${reason}`);
  }

  /** Drop every outstanding pre-stage probe. Synchronous: see `stop()`. */
  private cancelProbes(): void {
    for (const probe of this.probes.values()) this.clearTimer(probe.timer);
    this.probes.clear();
  }

  /** Drop a device's outstanding pre-stage probe, if it has one. */
  private cancelProbe(deviceId: string): void {
    const existing = this.probes.get(deviceId);
    if (!existing) return;
    this.clearTimer(existing.timer);
    this.probes.delete(deviceId);
  }

  private async disablePreStage(deviceId: string): Promise<void> {
    const listed = this.plan.preStageLights ?? [];
    if (!this.plan.preStage || !listed.includes(deviceId)) return;
    // The choice stays: "Keep lights updated, even while off" is still what the
    // household picked, and the review screen shows this lamp as the fallback
    // the next time it is opened. Only the lamp's own pass is withdrawn.
    this.plan = { ...this.plan, preStageLights: listed.filter(id => id !== deviceId) };
    this.preStageDisabled = { at: this.now(), deviceId };
    this.deps.log(
      `${deviceId} switched itself on from a colour write, so it will no longer be set before it `
      + 'turns on. It will be corrected as it comes on instead; the other lights are unaffected.',
    );
    // AWAITED: this is the one verdict this device type persists, and a write
    // that silently failed would switch the same lamp on again tomorrow night.
    await this.deps.onPlanChange(this.plan);
  }

  /**
   * Prove pre-staging on this household's own lights, from the pairing screen,
   * before it is switched on for good.
   *
   * Writes through the adapter rather than the queue: there is nothing to
   * coalesce and the answer has to be about one specific write.
   */
  async probePreStage(waitMs: number = PRE_STAGE_CHECK_MS): Promise<{
    deviceId: string | null; name?: string; stayedOff: boolean; restored: boolean; reason?: string;
  }> {
    const value = this.currentValue();
    if (!value) return { deviceId: null, stayedOff: false, restored: false, reason: 'no curve' };
    // Pre-staging is a way of writing to lamps, and this device writes to none.
    if (!keepsLightsUpdated(this.plan)) {
      return { deviceId: null, stayedOff: false, restored: false, reason: 'this device only publishes its values' };
    }

    await Promise.all(this.targetIds.map(id => this.adapter.refresh(id)));

    /**
     * A lamp this curve can actually pre-stage, on whichever axis it will be
     * written on.
     *
     * `light_temperature` alone skipped a colour-only lamp — which is the one a
     * coloured curve drives — so such a household was told there was nothing to
     * test.
     */
    const wantsColour = value.color !== undefined;
    const canPreSet = (id: string) => this.cache.supports(id, 'light_temperature')
      || (wantsColour && this.cache.supports(id, 'light_hue'));
    const index = this.targetIds.findIndex(id =>
      this.cache.state(id).actualOn !== true && canPreSet(id));

    if (index === -1) {
      return {
        deviceId: null, stayedOff: false, restored: false,
        reason: this.targetIds.some(canPreSet)
          ? 'every light is already on, so there is nothing to pre-set'
          : 'none of these lights takes a colour or colour temperature, so there is nothing to pre-set',
      };
    }

    const deviceId = this.targetIds[index];
    const name = this.targetNames[index];

    /**
     * A REFUSED write is the third outcome, and it means the same as the second.
     *
     * The probe asks one question — can this household's lamps be given a colour
     * while off? — and there turn out to be three answers, not two. The lamp
     * stays off (pre-staging works); the lamp comes on (it does not, and we put
     * it back); or the integration declines the write outright. A Hue Bridge
     * does the third for a lamp it considers "soft off":
     *
     *   device (light) <id> is "soft off",
     *   command (.color_temperature.mirek) may not have effect
     *
     * Unguarded, that threw out of the probe and reached the pairing screen as
     * the raw sentence above, under a button labelled "Test it". For the user it
     * means exactly what "it came on" means — pre-staging is not available here
     * — so it is reported that way, with the integration's own words kept as the
     * reason rather than discarded.
     *
     * Nothing was changed on the lamp, so nothing needs restoring.
     */
    try {
      /**
       * PLANNED, not hand-rolled, and this is the second half of the same bug.
       *
       * It wrote `light_temperature` straight through the adapter with no
       * `light_mode` first, unlike every production pre-stage write, which goes
       * through `planIntent`. Platform §6 measured that a lamp sitting in colour
       * mode refuses a temperature "from anything — this app or a direct API
       * write". On such a lamp the probe changed nothing, the lamp stayed off,
       * and it reported `stayedOff: true` — a FALSE PASS on the exact question
       * it exists to answer. That it takes a gating lamp to expose (one in
       * roughly thirty-six, §6) is what made it a false pass rather than a
       * failing test: it passes on nearly every lamp there is.
       *
       * The planner also picks the right axis: a colour-capable lamp under a
       * coloured point is written the point's colour, which is what pre-staging
       * would actually do to it.
       *
       * Safe to write `planned.writes` in order here specifically:
       * `planTemperature` and `planColor` each emit `light_mode` before the
       * value it governs, and this plans for exactly ONE device — so there is no
       * interleaving for the scheduler's `WRITE_ORDER` to have to fix. This path
       * deliberately stays off the queue: there is nothing to coalesce and the
       * answer has to be about one specific write.
       */
      const planned = wantsColour && this.cache.supports(deviceId, 'light_hue')
        ? planIntent(
          { type: 'color_absolute', hue: value.color!.hue, saturation: value.color!.saturation },
          [deviceId], this.cache, DEFAULT_BEHAVIOR,
        )
        : planIntent(
          { type: 'temperature_absolute', value: value.warmth },
          [deviceId], this.cache, DEFAULT_BEHAVIOR,
        );

      for (const write of planned.writes) {
        // Flagged like any other pre-stage write: this IS the definitive one,
        // and a screen the user is standing in front of must not book a failure
        // against a lamp whose refusal it is about to explain to them.
        await this.adapter.write(deviceId, write.capability, write.value, { preStage: true });
      }
    } catch (error) {
      return {
        deviceId,
        ...(name ? { name } : {}),
        stayedOff: false,
        restored: true,
        reason: messageOf(error),
      };
    }

    /**
     * The one timer in this file that `stop()` cannot cancel, so the wait is
     * followed by a check rather than made cancellable.
     *
     * `probes` holds the handles `stop()` clears; this handle is deliberately
     * not one of them, because a probe is a request the USER made and pausing
     * the device mid-test should not leave them staring at a button that never
     * answers. What must not happen is the work AFTER the wait: `refresh()`
     * re-creates a cache entry that `stop()` has just cleared, and the restore
     * below writes `onoff: false` to the lamp — from a runtime that is no
     * longer running, to a lamp the user's own test has just lit.
     *
     * Both callers (`api.previewDevice`'s sibling route and the pairing
     * screen's `testPreStage`) await the probe before stopping, so only a
     * `destroyAll` landing mid-probe reaches this. It is reported as a result
     * rather than thrown: the user asked a question and "the device was
     * switched off while I was answering" is an answer.
     */
    const stillRunning = this.lifetime.current();
    await new Promise(resolve => this.setTimer(() => resolve(null), waitMs));
    if (!stillRunning()) {
      return {
        deviceId,
        ...(name ? { name } : {}),
        stayedOff: false,
        restored: false,
        reason: 'the device was switched off before the test finished',
      };
    }

    await this.adapter.refresh(deviceId);

    const cameOn = this.cache.state(deviceId).actualOn === true;
    if (!cameOn) return { deviceId, ...(name ? { name } : {}), stayedOff: true, restored: false };

    // We turned it on, in a test the user asked for and was told about, so we put
    // it back.
    let restored = true;
    try {
      await this.adapter.write(deviceId, 'onoff', false);
    } catch {
      restored = false;
    }
    return { deviceId, ...(name ? { name } : {}), stayedOff: false, restored };
  }

  /**
   * "Test my {n} lights": prove pre-staging on EVERY lamp, and say which.
   *
   * The review screen's test, and the per-lamp successor to `probePreStage()`
   * above — which answers "can this household pre-stage?" off one lamp that
   * happens to be off, and so could never produce the per-lamp list that
   * "Keep lights updated, even while off" now stores (`preStageLights`).
   *
   * **A lamp that is ON is switched off first**, and that is what "each light
   * blinks once, then goes back to how it was" on the screen means. Testing
   * only the lamps that happened to be off would leave the rest untested, and
   * an untested lamp is never pre-staged — so a household testing in the
   * evening, with the lights on, would get a list of nothing.
   *
   * **In parallel, not in turn.** Each lamp's test is two waits long (settle
   * off, then `PRE_STAGE_CHECK_MS` to see whether the colour switched it on),
   * so a sequential run of six lamps passes the 20 s a pair view waits for any
   * answer — `emit()` in views/shared/emit.js — and the screen reports a
   * timeout for a test that is still running. Together, the whole test is two
   * waits long whatever the count.
   *
   * Every lamp is put back: one that was on is switched on again and given back
   * the brightness and the one colour axis the test wrote; one that was off and
   * came on is switched off again. Unlike `verifyStayedOff`, that is right
   * here, because the user asked for the test and is standing in front of it.
   */
  async probePreStageAll(waitMs: number = PRE_STAGE_CHECK_MS): Promise<{
    lights: PreStageLampResult[]; reason?: string;
  }> {
    const value = this.currentValue();
    if (!value) return { lights: [], reason: 'no curve' };
    // Pre-staging is a way of writing to lamps, and this device writes to none.
    if (!keepsLightsUpdated(this.plan)) {
      return { lights: [], reason: 'this device only publishes its values' };
    }

    // Captured ONCE, before any wait: see `probePreStage` for why the check
    // after the wait is what stands between a stopped runtime and a restore
    // write to a lamp nothing owns any more.
    const stillRunning = this.lifetime.current();
    const lights = await Promise.all(this.targetIds.map((deviceId, index) =>
      this.probeOneLamp(deviceId, this.targetNames[index] ?? deviceId, value, waitMs, stillRunning)));
    return { lights };
  }

  private async probeOneLamp(
    deviceId: string,
    name: string,
    value: CurveValue,
    waitMs: number,
    stillRunning: () => boolean,
  ): Promise<PreStageLampResult> {
    const wait = (ms: number) => new Promise(resolve => this.setTimer(() => resolve(null), ms));
    const result = (ok: boolean, restored: boolean, reason?: string): PreStageLampResult =>
      ({ deviceId, name, ok, restored, ...(reason !== undefined ? { reason } : {}) });

    await this.adapter.refresh(deviceId);

    // The axis pre-staging would actually write, which is the only one worth
    // testing: see `probePreStage` on why a temperature-only probe skipped the
    // very lamps a coloured curve drives.
    const onColour = value.color !== undefined && this.cache.supports(deviceId, 'light_hue');
    if (!onColour && !this.cache.supports(deviceId, 'light_temperature')) {
      // A brightness-only lamp has nothing to set in advance: a `dim` write is
      // what switches a lamp on (platform §12). Not a failure, just a fallback.
      return { ...result(false, true, 'takes no colour or colour temperature'), noColour: true };
    }

    // The mode too, which `reportedValues` leaves out: the test's own write
    // changes it, and a restore that does not put it back leaves the lamp
    // showing the axis it was NOT on. Fresh, because of the refresh above.
    const before = { ...this.cache.reportedValues(deviceId), light_mode: this.cache.state(deviceId).actualMode };
    const wasOn = before.onoff === true;

    try {
      if (wasOn) {
        await this.adapter.write(deviceId, 'onoff', false);
        await wait(waitMs);
        if (!stillRunning()) return result(false, false, 'the device was switched off before the test finished');
        await this.adapter.refresh(deviceId);
        if (this.cache.state(deviceId).actualOn === true) {
          return result(false, await this.restoreLamp(deviceId, before, onColour),
            'it could not be switched off to test it');
        }
      }

      // Planned rather than hand-rolled, for the reason `probePreStage` gives:
      // `light_mode` has to go out ahead of the value it enables (platform §6).
      const planned = onColour
        ? planIntent(
          { type: 'color_absolute', hue: value.color!.hue, saturation: value.color!.saturation },
          [deviceId], this.cache, DEFAULT_BEHAVIOR,
        )
        : planIntent({ type: 'temperature_absolute', value: value.warmth }, [deviceId], this.cache, DEFAULT_BEHAVIOR);
      for (const write of planned.writes) {
        await this.adapter.write(deviceId, write.capability, write.value, { preStage: true });
      }
    } catch (error) {
      // A refusal is the third answer and means what "it came on" means — see
      // `probePreStage`. The lamp may already be off by our hand, so it is
      // put back either way.
      const restored = stillRunning() ? await this.restoreLamp(deviceId, before, onColour) : false;
      return result(false, restored, messageOf(error));
    }

    await wait(waitMs);
    if (!stillRunning()) return result(false, false, 'the device was switched off before the test finished');

    await this.adapter.refresh(deviceId);
    const cameOn = this.cache.state(deviceId).actualOn === true;
    const restored = await this.restoreLamp(deviceId, before, onColour);
    return cameOn ? result(false, restored, 'it came on when it was set') : result(true, restored);
  }

  /**
   * Put one lamp back the way `probeOneLamp` found it, and say whether that
   * worked.
   *
   * `onoff` FIRST for a lamp that was on, and not last as `putBack` in the
   * circadian driver does it — because here the values are the question under
   * test: a colour sent to an off lamp is exactly what may or may not stick, so
   * it is sent once the lamp is on again.
   *
   * Then the lamp's own MODE, and the axis that mode shows (`AXES_FOR_MODE`),
   * the same rule `putBack` follows. The test wrote `light_mode` ahead of its
   * value (platform §6), so restoring only the axis the test wrote left a lamp
   * found at warm white in colour mode, showing a stale hue. Where the lamp
   * reported no mode it has only one, and the axis the test wrote is the one.
   */
  private async restoreLamp(
    deviceId: string,
    before: LiveValues,
    onColour: boolean,
  ): Promise<boolean> {
    try {
      if (before.onoff !== true) {
        await this.adapter.refresh(deviceId);
        if (this.cache.state(deviceId).actualOn === true) await this.adapter.write(deviceId, 'onoff', false);
        return true;
      }
      await this.adapter.write(deviceId, 'onoff', true);
      // A lamp that applies a held value on switch-on does it after the ack,
      // and would overwrite what follows. See RESTORE_SETTLE_MS.
      await new Promise(resolve => this.setTimer(() => resolve(null), RESTORE_SETTLE_MS));
      const mode = this.cache.supports(deviceId, 'light_mode') ? before.light_mode : undefined;
      if (mode !== undefined) await this.adapter.write(deviceId, 'light_mode', mode);
      const axes = mode !== undefined
        ? AXES_FOR_MODE[mode]
        : AXES_FOR_MODE[onColour ? 'color' : 'temperature'];
      for (const capability of [...axes, 'dim'] as Capability[]) {
        const previous = before[capability as keyof LiveValues];
        if (typeof previous === 'number') await this.adapter.write(deviceId, capability, previous);
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * The health inputs as of the last assessment, so a tick can tell whether
   * anything a verdict depends on has actually moved.
   *
   * `assessHealth()` used to run at start and on a target-set change and
   * NOWHERE else — `refreshTargets()` returns early on an unchanged
   * fingerprint, and `tick()` never asked. So the write-failure streak in
   * `light-target-adapter.ts`, whose whole stated purpose is that a runtime
   * must not "go on writing to that lamp every minute for ever behind a green
   * tile", did exactly that: a lamp cut at the wall stays `available: true`
   * (platform §6), the target fingerprint never moves, and
   * `unwritableTargets()` was consulted once, at start, when it was empty.
   *
   * Re-asking is cheap and is NOT the round trip §12 forbids on a tick:
   * `assessTargets` reads the in-memory catalogue, and the rest is this
   * runtime's own state.
   */
  private assessedInputs: string | null = null;

  /** What a verdict is computed FROM. Compared, never shown. */
  private healthInputs(): string {
    return [...this.adapter.unwritableTargets()].sort().join(',');
  }

  /**
   * Re-assess only when something a verdict depends on has changed.
   *
   * Guarded rather than unconditional because `assessHealth()` awaits
   * `retrySubscriptions()`, and a runtime whose lamps are all fine has no
   * reason to retry anything once a minute for ever.
   */
  private async reassessIfInputsMoved(): Promise<void> {
    if (this.healthInputs() === this.assessedInputs) return;
    await this.assessHealth();
  }

  /**
   * Targets present, and at least one of them able to change colour — in that
   * order of severity. There is no credential leg: this device type writes no
   * Flows, so a dead API key cannot affect it.
   */
  async assessHealth(): Promise<void> {
    await this.adapter.retrySubscriptions();
    // Recorded AFTER the retry, so what is remembered is what was assessed:
    // a retry that fixed a subscription changes the inputs it is compared to.
    this.assessedInputs = this.healthInputs();
    if (!this.plan.enabled) {
      this.setState('disabled');
      return;
    }

    if (!localNowResolved(this.deps.timezone(), this.now()).resolved) {
      this.setState('needs_repair', { key: 'state.noTimezone' });
      return;
    }

    /**
     * A device that only publishes is well whatever its lamps are doing.
     *
     * After the clock, because a curve needs to know what time it is to have
     * anything to publish; before the targets, because it never writes to them
     * and a lamp that is unreachable, or cannot change its warmth, costs it
     * nothing. Reporting those would take a working source offline — and a
     * remote's "On – with Lightkeeper" button reads it whatever its state.
     */
    if (!keepsLightsUpdated(this.plan)) {
      this.setState('ready');
      return;
    }

    const assessment = await assessTargets(
      this.deps.catalog, this.plan.target, this.adapter.unwritableTargets(),
    );
    if (assessment.state === 'needs_repair') {
      this.setState(assessment.state, assessment.detail);
      return;
    }

    /**
     * A curve-driven light pointed at lamps it cannot drive does nothing at all,
     * and would otherwise report 'ready' for ever. Some-but-not-all is already
     * 'partial' by way of assessTargets — a group where three of five lights can
     * change colour still works, and says so.
     *
     * "Cannot drive" is every axis this plan writes, not just temperature.
     * `planWrites()` sends a palette colour to a lamp with `light_hue` and the point's warmth to one
     * without, so a Colour Curve Light whose points carry colours drives a COLOUR-ONLY
     * lamp perfectly — and this reported it as "None of its lights can change
     * their warmth" and took the device offline. The pairing screen's own probe
     * tests such a lamp quite happily, so the two disagreed: pair it, watch the
     * test pass, save, and find it unavailable.
     *
     * Brightness is the third axis and was the next one missed, the same way:
     * an ordinary dimmable bulb has neither colour axis, `planWrites()` dimmed
     * it along the curve, and a device over nothing but such bulbs was taken
     * offline (reported from a real house, December 2026).
     */
    const wantsColour = this.plan.points.some(point => point.color !== undefined);
    const drivable = this.targetIds.some(id =>
      this.cache.supports(id, 'light_temperature')
      || (wantsColour && this.cache.supports(id, 'light_hue'))
      || (this.plan.adjustBrightness && this.cache.supports(id, 'dim')));
    if (this.targetIds.length > 0 && !drivable) {
      // Lamps that dim, under a plan that leaves brightness alone, are one
      // switch away from working — so say which switch.
      const couldDim = !this.plan.adjustBrightness
        && this.targetIds.some(id => this.cache.supports(id, 'dim'));
      this.setState('needs_repair', couldDim
        ? {
          key: 'state.brightnessNotFollowed',
          text: 'Its lights can only dim, and this plan does not set brightness.',
        }
        : {
          key: 'state.noWarmthTargets',
          text: 'None of its lights can change their warmth or brightness.',
        });
      return;
    }

    this.setState(assessment.state, assessment.detail);
  }

  /** Devices or zones changed: re-resolve without tearing the queue down. */
  async refreshTargets(): Promise<void> {
    return this.lifetime.run(async current => {
      const next = await resolveSnapshot(this.resolver, this.plan.target);
      if (!current()) return;
      // The fingerprint, not the id list — see target-snapshot.ts. This runtime
      // is the one where it matters most: it clamps every write to the target's
      // own light_temperature range, so a lamp re-paired under the same id with
      // a different range gets the wrong colour on every tick, forever.
      if (this.snapshot && this.snapshot.fingerprint === next.fingerprint) return;

      const { removed } = diffTargets(this.snapshot, next);
      // Revoke membership before awaiting teardown, so concurrent ticks cannot
      // enqueue fresh commands for a target we are already releasing.
      this.targetIds = next.ids;
      for (const deviceId of removed) {
        /**
         * The acceptance bar for the whole task: after a light leaves the plan,
         * switching it on must produce ZERO writes.
         *
         * It kept its capability subscription, so the rising edge of `onoff`
         * still arrived — and the rising edge is THE feature (platform §12), so
         * the runtime dutifully wrote a colour to a lamp that was no longer any
         * of its business.
         */
        this.scheduler?.cancelTarget(deviceId);
        await releaseTarget(deviceId, {
          unsubscribe: id => this.adapter.unsubscribe(id),
          cancelPending: id => this.adapter.cancelPending(id),
          cache: this.cache,
        });
        if (!current()) return;
        this.fadeOuts.delete(deviceId);
        if (this.overrides.delete(deviceId)) {
          this.history.events.add({ at: this.now(), type: 'override_cleared', deviceId, reason: 'target_removed' });
        }
        this.lastWritten.delete(deviceId);
        // Same reason as in stop(): a light that leaves and later rejoins the plan
        // must not be gated against what we wrote to it while it was ours.
        this.lastColorWritten.delete(deviceId);
        this.preStageDeclines.delete(deviceId);
        this.preStageBackoff.delete(deviceId);
        this.cancelProbe(deviceId);
      }

      /**
       * The fingerprint moved, so every standing pre-stage backoff is re-tested.
       *
       * The fingerprint covers each target's capabilities and ranges, and the
       * thing it catches — a lamp re-paired or replaced under the same id — is
       * exactly the fact that would make a refuser start accepting. Cheaper than
       * being precise about which lamp changed, and wrong in the harmless
       * direction: at worst three more off-periods of re-testing.
       */
      this.preStageBackoff.clear();

      this.snapshot = next;
      this.targetNames = next.names;
      this.resolver.primeCache(next.devices, this.cache);
      await this.subscribeAll({ prime: true });
      if (!current()) return;
      this.deps.log(`Circadian targets re-resolved: ${next.ids.length} light(s)`);

      await this.applyNow('targets changed');
      await this.assessHealth();
    });
  }

  async updatePlan(plan: CircadianPlan): Promise<void> {
    this.plan = plan;
    await this.stop();
    await startRuntime(this, () => this.start(), this.deps.log);
  }

  async stop(): Promise<void> {
    /**
     * The pre-stage probes are cancelled before the first await, and again in
     * the cleanup for any a still-running start armed in between.
     *
     * A probe that fires after stop() already does nothing, because it checks
     * the lifetime and `lifetime.stop()` bumps that synchronously. But its timer
     * stayed armed until the cleanup ran, behind the lifetime lock, and platform
     * §17 says that cleanup may never run during app shutdown. Nothing that can
     * fire should outlive the runtime that armed it.
     */
    this.scheduler?.stop();
    this.adapter.suspend();
    this.cancelProbes();
    return this.lifetime.stop(async () => {
      this.cancelProbes();
      this.writeGeneration.clear();
      this.scheduler?.stop();
      this.scheduler = null;
      // The adapter's own pending checks outlive this runtime unless released.
      await cleanupResources([
        () => this.adapter.unsubscribeAll(),
      ], this.deps.log);
      this.cache.clear();
      for (const deviceId of this.overrides.keys()) {
        this.history.events.add({ at: this.now(), type: 'override_cleared', deviceId, reason: 'runtime_stopped' });
      }
      this.overrides.clear();
      this.fadeOuts.clear();
      this.lastWritten.clear();
      // The colour side of the same bookkeeping, and it used to be left standing
      // here while its temperature counterpart was cleared. `updatePlan()` is
      // stop-then-start and `start()`'s own apply is NOT forced, so a plan change
      // left `colorHasMoved()` comparing the new curve's colour against a record
      // from the old one — and declining the first write.
      this.lastColorWritten.clear();
      this.preStageDeclines.clear();
      this.preStageBackoff.clear();
      this.targetIds = [];
      this.targetNames = [];
      // Or the next refresh diffs the new plan's targets against the old plan's.
      this.snapshot = null;
    });
  }

  /**
   * There are no Flows to remove, which is the one line worth writing here: a
   * reader coming from ControllerRuntime or ScheduleRuntime will look for the
   * bridge cleanup and should find out immediately that there is none.
   */
  async destroy(): Promise<void> {
    await this.stop();
  }

  /** See `VisibleState`, which owns the when-did-it-move rule. */
  private setState(state: ControllerState, detail?: StateDetail): void {
    this.visible.set(state, detail);
  }


  /** Never exposes secrets or unrelated Homey configuration. */
  diagnostics(): CircadianDiagnostics {
    // Before anything is read: a lapsed override must not be drawn as a
    // standing one on the settings page or the device tile.
    this.expireOverrides();
    const timezone = this.deps.timezone();
    const clock = localNow(timezone, this.now());
    // The RESOLVED points, not the stored ones: a circadian light's boundaries
    // are re-derived from its zones against today's sun, so reporting the stored
    // snapshot here would show a diagnostics reader times the runtime is not
    // using — which is the exact confusion diagnostics exist to end.
    const points = this.resolvedPoints();
    const value = points.length > 0 ? this.currentValue() : null;
    const next = nextPointAfter(points, clock.minutesOfDay);

    return {
      sampledAt: this.now(),
      writeHistory: this.adapter.writeHistory(),
      ...this.history.snapshot(),
      controllerId: this.controllerId,
      kind: this.deps.kind ?? 'curve',
      // How many times the VISIBLE state has moved. A device stuck on a
      // stale message with a rising revision means the device layer is not
      // rendering what it is being told.
      stateRevision: this.visible.revision,
      name: this.deps.displayName(),
      state: this.visible.current,
      enabled: this.plan.enabled,
      // The two facts every "it went the wrong colour at the wrong time" report
      // needs, and the only place the resolved timezone is visible at all.
      timezone: timezone ?? 'process-local',
      localTime: describeClock(clock),
      points: resolvePoints(points).map(point => ({
        id: point.id,
        at: formatMinutes(point.minute),
        warmth: point.warmth,
        ...(point.brightness !== undefined ? { brightness: point.brightness } : {}),
        ...(point.color !== undefined ? { color: point.color } : {}),
      })),
      now: value,
      nextPoint: next ? { id: next.id, at: formatMinutes(next.minute), inMinutes: next.inMinutes } : null,
      adjustBrightness: this.plan.adjustBrightness,
      preStage: this.plan.preStage,
      preStageLights: [...(this.plan.preStageLights ?? [])],
      writesLights: keepsLightsUpdated(this.plan),
      preStageDisabled: this.preStageDisabled,
      targetIds: this.targetIds,
      targetNames: this.targetNames,
      targets: this.targetIds.map(id => ({
        id,
        on: this.cache.state(id).actualOn ?? null,
        canWarm: this.cache.supports(id, 'light_temperature'),
        canDim: this.cache.supports(id, 'dim'),
        // `light_hue` and not `light_mode`, because that is the capability the
        // colour/temperature split itself tests — see planWrites.
        canColor: this.cache.supports(id, 'light_hue'),
        overridden: this.overrides.has(id),
        override: this.overrides.get(id) ?? null,
        reported: this.watchedValues(id),
        lastWritten: this.lastWrittenFor(id),
        ...(this.preStageDeclines.has(id)
          ? { preStageDeclined: this.preStageDeclines.get(id)! }
          : {}),
        ...(this.preStageBackoff.has(id)
          ? { preStageBackoff: this.preStageBackoff.get(id)! }
          : {}),
        ...(Object.keys(this.ignoredWritesFor(id)).length > 0
          ? { ignoredWrites: this.ignoredWritesFor(id) }
          : {}),
        ...(Object.keys(this.approachingWritesFor(id)).length > 0
          ? { approachingWrites: this.approachingWritesFor(id) }
          : {}),
        // Only when it has happened: a row of zeroes on every target would bury
        // the fields that mean something.
        ...(this.fadeOuts.has(id) ? { fadeOutOverrides: this.fadeOuts.get(id)! } : {}),
      })),
      lastAction: this.lastAction,
      recentFailures: this.adapter.failures(),
      recentWrites: this.adapter.writes(),
      schedulerReady: this.scheduler !== null,
    };
  }
}
