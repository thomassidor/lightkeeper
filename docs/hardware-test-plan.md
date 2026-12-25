# Hardware test plan

What to do before a release, on a real Homey. About 15 minutes plus the script's run.

**Every line is numbered `T1`, `T2`, … and a number is never reused.** They are not in sections any more, so a line keeps its number when the pass around it changes. Old reports written against the previous `section.line` numbering are still readable — the mapping is in [`hardware-test-coverage.md`](hardware-test-coverage.md#the-old-numbering).

## 1. Set up

1. **Mint two Personal API Keys.** my.homey.app → this Homey → Settings → API Keys → New API Key.
   - One for the **app** — paste it into Homey settings → Lightkeeper.
   - One for the **script**, with **full access** — it reads devices and zones, reads and writes Flows, and calls the app's own API. A key's permissions cannot be widened later.
   - They must be different: a key holds a single session, and two holders evict each other.
2. **Install:** `npx homey app install`. On a bare `× Missing File`, try `--clean`; if `--clean` fails, try without it. Neither is always right.
3. **Pair one device by hand** — any type. The script builds the rest, but nothing else puts a real pairing sheet in front of you. Note anything that looks or reads wrong.

## 2. Run the script

```bash
node scripts/verify-hardware.mjs spike       # first — can it reach the Homey?
node scripts/verify-hardware.mjs memory      # the footprint, on its own — read-only
node scripts/verify-hardware.mjs full --yes  # then — the rest of the pass
```

**Safest: write the config file yourself**, in an editor, so no key is ever typed at a terminal
prompt. Create `scripts/hardware-env.json` (gitignored):

```json
{
  "address": "http://192.168.1.23",
  "key": "the key you made for the script",
  "appKey": "the key the app holds — omit this line to skip T35-T41",
  "room": "Office"
}
```

`room` keeps the test lamps to one room, and is the one containment worth setting. The pass switches
lamps on and off, writes colours to them and power-cycles one, so without it that happens to
whichever lights sort first across the whole house — including lamps your own Lightkeeper devices
drive. Omit it to use every room — except for `control`, whose "Test my lights" switches lamps that
are ON off to test them: with no `room` it refuses rather than guess, and it reaches the whole house
only when you type `--house`. `flowcards` never writes to a lamp one of your own devices drives.

If the file is missing the script asks for the values instead and offers to save them. It hides
keys as you type, but a terminal that mangles that would put a live credential in your scrollback —
so prefer the file.

`full` **builds one of each device type**, tests those, and **deletes them again** at the end. It
names everything it builds `[verify] …` and only ever touches devices carrying that mark,
re-checking it against the Homey immediately before each permanent delete — so a controller,
schedule, circadian or Colour Curve Light **you** paired is never chosen, never written to and never
deleted. You can run this on the Homey you live with.

Three things it still does to the whole Homey, because they cannot be scoped to one device:

- `credential` removes the app's stored API key and puts it back, and there is one key for the whole
  app. Every controller and schedule on the Homey — yours too — goes to "needs credential" for up to
  a minute and then recovers. Nothing is deleted.
- `restart` restarts the app, so every Lightkeeper device is briefly unavailable.
- The lamps are shared. Set `room`.

If it says a device type from an earlier run is still there, it reuses that one rather than building
a second — run `teardown --yes` first if you want it rebuilt. A device of yours never counts: the
pass builds its own alongside it.

**Paste its whole output into the report.** Every line is numbered. `OK` and `SKIPPED` need nothing from you; `SKIPPED` means that line was **not** tested. Every number the script prints — including the fifty-odd that are not written out as a line below, because the script answers them whole — is listed with its meaning in [`hardware-test-coverage.md`](hardware-test-coverage.md#every-line-the-script-reports).

Two flags worth knowing: `--json <path>` writes every result, the app version, the firmware and the build shape to a file (no key and no address in it, but your device and room names — write it under the gitignored `temp/`), and `--strict` makes a `SKIPPED` line fail the exit code — for a dedicated test Homey, where "nothing to test against" is itself the fault. **Ctrl-C puts back what the pass changed** — the app's API key, every lamp it switched or set, a schedule's windows, name and switch — and then exits; Ctrl-C twice skips that. At the end of `full` the script prints every unticked line below that it did not answer, read from this file.

## 3. Check these yourself

The script cannot do these. Report each by its number.

- [ ] **T3** Devices → Add device → Lightkeeper lists five device types, with five **different**
  pictures. (All five are real as of 16 September 2026 — the Room-sensing Light's placeholder disc
  was the last one, and replacing it closed the publish blocker in `artwork/provenance.md`.) (It
  draws no icon at all from a CLI install — that is normal and resolves on publish.)
- [ ] **T9** Press the mapped button. The lights respond.
- [ ] **T10** Hold the ramp button. It ramps, and **stops when you let go** — and never runs longer than about 10 seconds.
- [ ] **T11** Turn the dial. The lights move by a sensible amount — **not** straight to full.
- [ ] **T53** Run `npm run render:views` and open `.views/index.html`. Every pairing screen, on one page. Anything that looks wrong, say which screen. *13 Sep 2026: all 15 authored screens rendered and compared against the design canvases in `docs/design/`. They still want a human eye on a phone, which is what T112 is.*
- [ ] **T54** Anything you noticed while pairing by hand in step 1 that looked or read wrong.

## 4. This release

**1.1.0 — a light schedule can check that its lights came on.** One new option, *Check that lights
came on* in a schedule's Settings, off by default. The suite drives it against stateful fake lamps
with a fake clock: resends at 20 s, 1 min and 3 min, a lamp seen on once is never resent, a give-up
goes to `partial`, and an off boundary, a plan change and `stop()` all leave nothing armed. What it
cannot see is a real lamp missing a real boundary, and a person at the wall switch. Those are these
four lines, on one `[verify]` schedule pointed at one lamp you can unplug.

**1.1.1 — the *Set lights the Lightkeeper way* card leaves a light changed by hand alone.** One new
optional card argument, and an absent value means the new behaviour. T212-T214 are its three lines,
listed below the 1.1.0 block.

**1.1.2 — the same card, made to see what 1.1.1 missed.** No new setting. T215-T217 are run in the
room that reported it, with its own motion Flow, and are listed below the 1.1.1 block.

**1.1.3 — a circadian or Colour Curve Light over lamps that can only dim.** The suite proves the
state and the writes; T218 and T219 are the same on a real dim-only lamp, and are listed below the
1.1.2 block. Both were run on 25 December 2026, on firmware 13.7.1-rc.5. This release also carries
**`homey-api` 3.21.3**, and Thomas chose to upload it without the full pass: installed, every device
came back in the state it was in and the stored key stayed valid, and that is all hardware has said
about it. The next release still owes it the full pass.

### 1.1.0 — Check that lights came on

- [x] **T208** **Off by default, and an existing schedule is unchanged.** After the install, every
      schedule that existed before reads *Check that lights came on* unticked in its Settings, and
      `node scripts/diagnostics.mjs` prints `check that lights came on: off` for each.
- [ ] **T209** **A lamp that missed the boundary is switched on.** Tick the option on a schedule
      whose block starts in two minutes, and unplug (or otherwise take offline) its lamp just before
      the block starts. Plug it back in about 30 s later. Within the next look (1 min, or 3 min) the
      lamp comes on at the block's brightness and colour, and diagnostics shows `all_on` with one or
      two resends.
- [ ] **T210** **A person switching it off is not overruled.** Same schedule, lamp plugged in: let
      the block start, wait until the lamp is on, then switch it off in the Homey app within the
      first minute. It stays off for the next five minutes. Diagnostics shows `all_on` with
      0 resends.
- [ ] **T211** **A lamp that never comes on is reported.** Leave the lamp unplugged through the
      whole block start. After about 3½ minutes the device tile reads "1 of 1 light did not turn on
      at the last block", diagnostics lists it under *Worth a look*, and no further write reaches
      it. Pausing the schedule and resuming it clears the tile.

### 1.1.1 — The *Set lights* card leaves a light changed by hand alone

Run by hand, on a Flow of your own: the suite fires reports through fakes, and what it cannot see is
how a real lamp reports a change made in the vendor app, and whether a card built before the new
argument existed still runs.

- [ ] **T212** **An existing card still runs, and now respects.** Leave a motion Flow built before
      this install untouched (its card has no value for *Lights changed by hand*). Trigger it: the
      lamps are set as before. Then dim one lamp in the Homey app and trigger motion again. That
      lamp stays where you put it and the others are set. The app log reads `1 left alone after a
      change by hand`.
- [ ] **T213** **Switching it off ends it.** Same lamp: switch it off and on, then trigger motion.
      It is set again.
- [ ] **T214** **Overrule wins.** Copy the Flow, choose *Set them even if changed by hand*, dim a
      lamp by hand and run the copy. The lamp is set, and the original motion Flow then sets it too.

### 1.1.2 — The *Set lights* card sees what 1.1.1 missed

Run by hand, in a room whose motion Flow uses the card on a Homey GROUP and on single lamps. The
suite drives lamps that obey and echo; what it cannot see is a Hue bulb's own timing after power-on,
and how quickly a person reaches for the dimmer.

- [ ] **T215** **Turned up straight after motion.** With the room's lights off, walk in. As soon as
      the card has switched them on, turn one lamp up in the Hue app within ten seconds. Keep
      moving so motion fires again. The lamp stays up, and the app log reads `found on the next
      run` for it.
- [ ] **T216** **One spot of a group.** Turn up one spot of the group the card names, in the Hue
      app. Trigger motion again. That spot stays up and the other spots are still set. The app log
      names the spot's id, never the group's.
- [ ] **T217** **Nothing to change, nothing written.** Leave the room alone and let motion fire
      twice in a minute. The second run's log reads `0 write(s)` with `already set`, and no lamp
      flickers.

### 1.1.3 — Lamps that can only dim

On a lamp whose device in Homey has a brightness slider and no colour or temperature control.

- [x] **T218** **It is available, and it dims.** Pair a Circadian light over only that lamp, with
      the lamp on. The device is available, the lamp goes to the brightness its *Brightness now*
      shows, and the review screen offers two ways to control lights, not three.
- [x] **T219** **Brightness off is explained.** In Repair, turn *Set brightness too* off and save.
      The device is unavailable and says to turn that switch on. Turn it on again and save: it is
      available within a few seconds.

**1.0.0 — out of early access, the install, and the brightness scale gone.** Beyond the fixes in its
changelog, 1.0.0 is 0.6.6's code with updated development tools and one product change: every
brightness is Homey's own number, and the *Brightness scale* setting is gone. So its four lines are
about the new Homey CLI, the promise itself, and a house crossing that change. The 0.6.6, 0.6.5 and
0.6.0 blocks below it were worked through by hand on the reference Homey in the months leading up
to 1.0.0. They stay as the checklist to re-run when a change touches what they cover; their boxes
were not ticked line by line, so the end of `full` still lists them.

### 1.0.0 — the install, and the promise

- [x] **T204** **A launch install with CLI 4.6.1.** With no `.dev-build` file, `npx homey app install`
  succeeds (a bare `× Missing File` is retried plainly, never with `--clean`), the app starts, and
  `node scripts/diagnostics.mjs` reports `credential: present=true valid=true` — the stored key
  survived — and no evidence recorder.
- [x] **T205** **Devices made on 0.6.6 need nothing.** Every device that existed before the install
  is still `ready` afterwards, with its lights, schedule, curve or response and its Settings exactly
  as they were — no Repair, no re-adding. This is the 1.0 promise, run once against the release
  that makes it.

### 1.0.0 — the brightness scale is gone

**T201–T203 are retired unrun**: they tested the *Brightness scale* setting, which was removed
before anything was published. Every brightness is Homey's own `dim` now, and devices stored on the
old natural scale are converted once, on the first start of this build. The suite proves each
store's conversion step and each engine writing a stored number as it is; what it cannot see is a
real house crossing the migration, which is what these two are.

- [ ] **T206** **A house on the natural scale crosses without a visible change.** On a Homey whose
      devices were set up before this build (and whose settings page never chose *Same as Homey*),
      note a lamp's own slider in the Homey app while a curve or Room-sensing Light drives it, then
      install this build. The lamp does not move. Open the device in Repair: its brightness reads
      the number Homey's slider shows (a point that said 74% now says 52%), and `node
      scripts/diagnostics.mjs --raw` shows each plan at its new `schemaVersion`.
- [ ] **T207** **50% is 50%.** Set a Colour Curve Light's points to 50% (brightness on): within a
      minute the lamp's own slider in the Homey app reads 50%, and so does the device's *Brightness
      now* tag. A remote's *Set brightness* at 60% lands at 60%. Homey settings → Lightkeeper has no
      *Brightness scale* section.

**0.6.6 — capability icons, the control and Transition settings, the Transition choice and the
brightness scale.** 0.6.6's fifteen live lines are first: T181 and T195–T200 take ten minutes with a phone each, T187–T190 want an afternoon of the day going by, and
T191–T194 want the Homey switched to another language for a few minutes. T182–T186 are retired
unrun: they tested a picker on the tile, which moved into the device's Settings before anything was
published.

**0.6.5 — the Flow surface, a tenth job on a remote button, and a general code review.**

Normally the previous release's lines are deleted here once they have been run. These are kept,
because nothing was published between 0.6.0 and 1.0.0 and they are still the best checklist for the
screens and engines those releases reshaped. They are kept apart rather than merged — 0.6.5's are
specific and take a few minutes each, while 0.6.0's is a full pass with a phone.

Most of these need a phone, and that is the point: `verify-hardware.mjs` drives pair sessions and
the Flow cards over the Web API (platform §14), so it proves the HANDLERS answer. It cannot see a
screen. **It does answer the machine-readable half of several**, and says which by number:
`control` T166–T173, `flowcards` T147 and T149–T151, `jobs` T152–T154, `settings` T137. A line the
script answers in part is still yours — the end of `full` lists it with a `*` — and its report line
says what it left for you.

### 0.6.6 — icons on the value rows, and two choices in the device's Settings

Two things the suite cannot see: what Homey draws, and what the phone's Settings page does with a
driver's settings. None of these is answered by `verify-hardware.mjs`. Use one device of each engine
type — a circadian light, a Colour Curve Light, a Room-sensing Light — paired BEFORE this build, so
T199 comes free.

- [ ] **T181** **The icons, on a PUBLISHED build.** The value rows (*Brightness now*, *Colour
      temperature now*, *Colour now*, *Daylight outside*) each carry Homey's own icon — dim, light
      temperature, hue, luminance. **A blank icon on a `homey app install` is expected and not a
      failure** (platform §10: icons come from Athom's CDN, which only holds published builds), so run
      this on the test channel. On a dev install, check only that the rows are there.
- [ ] **T195** **The device opens on its values, and Settings changes the mode.** Tap the circadian
      light: the first thing shown is its value rows and switch, not a choice. Open its Settings
      (the gear): *How Lightkeeper controls your lights* and *Transition* are there. Choose *Don't
      change lights automatically* and save. Switch one of its lamps off and on: the lamp comes on
      where it was left and stays there, and `node scripts/diagnostics.mjs` shows no writes from that
      device. Restart the app: Settings still say *Don't change*. Choose *Keep lights updated while
      they're on* and repeat the switch-on: the lamp is changed a moment after it comes on.
- [ ] **T196** **A Room-sensing Light offers two.** Its Settings list exactly *Keep lights updated
      while they're on* and *Don't change lights automatically*.
- [ ] **T197** **"Before", chosen in Settings on a device never tested, says so.** On a Colour Curve
      Light whose review-screen test has never run, choose *Keep lights updated, even while off* and
      save. The device's page shows the warning telling you to run the test in Repair, and its lights behave
      as *after*. Run the test in Repair, save, and the warning is gone.
- [ ] **T198** **A Repair moves Settings.** Change the choice and the Transition on Repair's screens
      and save: the device's Settings show both new values without a restart.
- [ ] **T199** **An old device loses the picker and shows its own values.** Every engine device
      paired before this build no longer has the picker row after the update, and its Settings show
      what its plan holds rather than the defaults — an existing circadian light reads *Quick*. The
      Light Remote and the schedule have no such settings at all.
- [ ] **T200** **A Transition chosen in Settings reaches the lights.** On the Colour Curve Light,
      change *Transition* from *Balanced* to *Gradual* and save. Open Repair: its curve screen and the
      *Transition* row on *Ready to add* both say *Gradual*, and the next minute's write follows the
      new shape (`node scripts/diagnostics.mjs` — the target moves steadily rather than easing).

### 0.6.6 — Transition: Gradual, Balanced or Quick

The shape itself is proved by the suite, against the engine and against the screens' own copies.
What it cannot see is a stored device crossing the migration, and a real day on real lamps. Use the
same three pre-existing devices as T199.

- [ ] **T187** **The migration chose what it says.** After the update, open each device in Repair and
      go to the editing step: the circadian light's *Transition* card has **Quick** checked, the
      Colour Curve Light and the Room-sensing Light have **Balanced**. None of them came up
      unavailable. `node scripts/diagnostics.mjs` shows each plan at `schemaVersion` 2.
- [ ] **T188** **A circadian light blends, and the boundary is the halfway point.** On the circadian
      light, choose *Gradual* and save. Over the next hour its published *Colour temperature now*
      moves every few minutes rather than holding — the day is no longer flat between boundaries. At
      the minute its morning boundary falls (the review's *Follows the sun* row), the published
      warmth is halfway between the morning and midday values, whichever transition is chosen.
- [ ] **T189** **The Room-sensing Light's shape reaches the lamps.** With a sensor, set the two
      thresholds either side of what the room reads now, then switch between *Gradual* and *Quick*
      and save each: the published *Brightness now* moves between the two and the lamps follow
      within a minute. Readings below *dark* and above *bright* give the same brightness under all
      three.
- [ ] **T190** **The card and the row look like the design.** On a phone: the card sits where the
      handoff puts it on all three editing steps (below *When the room is bright*, below the zone
      rows, below *Add a time*), one line of description per row with the curve at the end, and the
      last row of *Ready to add* reads *Transition — Balanced* and taps back to that step.

### 0.6.6 — thirteen languages

The suite proves every string exists in every language with the right plural forms; it cannot see a
phone set to Arabic. `npm run render:views -- --lang de` (and `ar`, `pl`) draws the screens first —
look at those before picking the phone up. None of these is answered by `verify-hardware.mjs`.

- [ ] **T191** **A second language, end to end.** Set the Homey to Danish (or any language you read
      besides English). Pair one Room-sensing Light: every screen, the review, the default device
      name ("Stue – rumfølende lys" or similar — not "Stue daylight") and the device page are in
      that language, and the counts read correctly for 1 and for several lights.
- [ ] **T192** **Arabic reads right to left.** Set the Homey to Arabic and open a Light Remote's
      pairing flow as far as the buttons screen: text is right-aligned, the select chevron sits on
      the left, and the timeline, sliders and charts still run left to right (by design —
      `docs/localisation.md`). Nothing overlaps or is cut off.
- [ ] **T193** **Polish or Russian plurals.** Set the Homey to Polish or Russian and look at a count
      of 2, of 5 and of 22 lights — the light picker's "chosen" line and the review's lights row show
      three different noun forms where the language needs them.
- [ ] **T194** **The Flow cards and the tile.** Still in a non-English language: the *Set lights*
      card's title and its three argument labels, the *It is dark enough* condition, and a device
      tile's four value rows and its two Settings are all translated. The settings page follows too,
      apart from the event and write logs, which are English on purpose.

### 0.6.5 — the Flow surface, the switch-on work, and the code review's three

The fixes whose evidence is not in the suite. Everything else is covered by a unit test, and the ones
that could be were run against the old code first to confirm they fail on it.

T139 and T141 are the switch-on work and need a room whose lights are OFF to begin with. The
colour-on-arrival and test-button lines that stood beside them (T138, T140) are retired: the switch
and the one-lamp test they exercised moved to the review screen, and T166–T168 below replace them.

- [ ] **T139** Brightness is still late, and that is correct. On the T168 device, with **Set
      brightness too** on (the default now), repeat T168's switch-on. The colour must be right on
      arrival and the brightness must NOT be — a brightness write turns an off lamp on, so it can
      only follow. If brightness is also right on arrival, something is pre-staging `dim` and that is
      a defect, not an improvement.
- [ ] **T141** A lamp that ignores a write is not read as a person. Needs a lamp that snaps to a
      coarser step than it declares — on the reference Homey the Dining room lamps take `dim` in tenths
      while declaring hundredths. Drive one to a level that quantises away (a Room-sensing Light at
      its dark end will), leave it an hour, then read `/diagnostics`: the target must show
      `overridden: false` and an `ignoredWrites` count, and `recentControlEvents` must carry
      `report_ignored` with reason `write_ignored` rather than an `override`. Before this release the
      same lamp reported `overridden: true` and its device stopped writing for four hours at a time.
      Then nudge that lamp by hand in the vendor app to somewhere it has NOT been, and confirm an
      `override` IS raised within a tick — forgiving a stuck lamp must not have cost a real one.

- [ ] **T135** A rejected API key, twice. Paste a key with **read-only** permissions into Homey
      settings → Lightkeeper. It must be refused with "does not have permission to manage Flows",
      the key you already had must keep working, and every device must stay as it was — no tile
      going to "needs credential". Do it a second time, then paste the good key again: both
      rejections used to leave a live connection behind, and the only way to see that from outside
      is that nothing degrades over repeated attempts. Check `/diagnostics` afterwards for the
      credential block reading `present=true valid=true`.
- [ ] **T136** The circadian try-it screen, across two sessions. Add a circadian light, open
      **Try it**, scrub the day so the lamps visibly change, then **close the pairing sheet
      without** pressing "Stop preview" — the lamps stay where the preview left them, which is
      expected. Now start a **second** circadian light on a **different** set of lamps, open its
      Try it, scrub, and press "Stop preview". Only the second set may move, and it must return to
      how it was. The first set staying put is the pass; the first set changing is the bug this
      line exists for.
- [ ] **T137** A Colour Curve Light and the settings page. With at least one of each device type
      paired, open Homey settings → Lightkeeper: every section must render — the API key box, all
      five device lists, the Flows section and the recent-writes log. One device that cannot
      describe itself used to blank the whole page, so "it loaded at all" is the assertion. Then
      open **Flows → Delete orphaned Flows** and confirm it names a count and a list before
      offering the button, and that pressing it with nothing orphaned offers no button at all.

T142–T145 are the diagnostics findings. Each one is a fact the suite now asserts in the abstract and
that only a real house can show at its real cadence — the capture they came from is a day of six
devices over fourteen lamps, and none of these lines takes more than reading `/diagnostics` twice.

- [ ] **T142** The pre-stage backoff, in a room that actually switches. Needs a room on a motion
      sensor whose lamps decline a colour while off — `recentFailures` naming `soft off` is how you
      find one. Pair a circadian light or Colour Curve Light over it with pre-staging ON and leave it
      a few hours. In `/diagnostics`, the refusing target must carry `preStageBackoff` with
      `periods: 3` and a `retestAt` about a day out, and `recentFailures` must no longer be wall to
      wall with that one message. Then confirm `recentWrites` still shows those writes with
      `ok: false` and `preStage: true` — the evidence moves, it does not disappear. Before this
      release the same room produced roughly 326 refused writes a day and a failure ring 50 of 50
      full of them.
- [ ] **T143** And that it is per LAMP, not per device. On the same device, a target that stages
      correctly must have no `preStageBackoff` at all and must go on being written to. Four of
      thirteen Hue bulbs behind one bridge refuse while nine take it, so a mixed room is the normal
      case rather than a contrived one — a device-wide stand-down would be the defect.
- [ ] **T144** The feedback count survives a rename. On a Room-sensing Light whose `/diagnostics`
      shows `feedbackRisk: "increasing_sensor_response"` and a non-zero `feedbackObservations`, open
      Homey settings → Lightkeeper and confirm the device's card carries the running count in
      words. Then RENAME the device, or add a lamp to it, and read `/diagnostics` again: the count
      must be unchanged. Then edit the response's bright end and read it once more: now it must be
      zero. Before this release any edit at all cleared it, and it accrues about twice a day — so
      the five it needs was rarely reachable.
- [ ] **T145** A sensor that stops, and one that is merely quiet. Take the battery out of a lux
      sensor a Room-sensing Light reads, and leave it more than twelve hours. The device must go
      **partial** naming the sensor and the hours, its lights must stay where they were rather than
      going dark, and `/diagnostics` must still show `source: "sensors"` — the reading is still
      used, which is the point. Put the battery back and confirm it returns to ready. Separately,
      confirm a sensor in a still room that has simply not reported for a few hours is NOT flagged.

T146–T151 are the Flow surface, and every one of them needs the Flow editor as well as a phone.
T146 is the one that cannot be skipped whatever else is: a driver's capability list only ever reaches
devices paired AFTER the change (platform §18), so the whole feature rests on a sync at device start
that nothing already installed has ever exercised.

- [ ] **T146** The rows arrive on a device you already have. Install this build over a Homey that
      already has a circadian light, a Colour Curve Light, a light schedule and a Room-sensing Light —
      **without** re-pairing any of them. Within a minute each tile must carry its new rows:
      brightness and colour temperature on the circadian light and the schedule, those plus the
      colour on the Colour Curve Light, brightness and daylight on the Room-sensing Light. A device
      showing none of them means the sync did not run; a device showing one it should not carry means
      `valueCapabilities` disagrees with its `driver.compose.json`. Check the app log for
      `Added the lightkeeper_… capability` lines, one per row per device.
- [ ] **T179** The upgrade path, on a **dedicated test Homey only** — never the one you live with,
      because the first half installs an OLDER build over stored plans, and a build that cannot read
      a plan written by a newer one quarantines the device (T121). There are no release tags yet, so
      "the previous release" is a commit: `git worktree add ../lk-prev <commit>` for the last build
      you shipped to anybody, then in that worktree `npm ci` and `npx homey app install` (the CLI's
      own `homey login` session, not a Personal API Key). Pair one of each device type there with
      that worktree's own `node scripts/verify-hardware.mjs pair --yes`, and save its
      `node scripts/diagnostics.mjs --save`. Then from THIS checkout, a plain `npx homey app
      install` — never `--clean`, which is the one that can take the stored key with it. Every device
      must come back available with its plan intact: `node scripts/verify-hardware.mjs spike flows
      repair --yes` must show T178 OK, the same Flow ids for each device as before (T8/T16), and T46
      seeded; then T146 on those devices. Remove the worktree afterwards. Not automated, and why is
      in [`hardware-test-coverage.md`](hardware-test-coverage.md#what-the-script-still-cannot-answer).
- [ ] **T147** The values are right, and they move. Read a circadian light's colour-temperature row
      against the same device's **now** block in `/diagnostics`: they must agree to two decimals.
      Leave it an hour and confirm the row has moved and the device's Insights chart has points —
      roughly one every three minutes, not one a minute. Sixty a minute means the gate is not
      working. On a Colour Curve Light sitting in a coloured stretch, the colour row must read the
      palette name, and while it blends between two it must read both with an arrow between them.
      On a schedule, both rows must be empty between windows and fill when one starts.
- [ ] **T148** The tag gives the same light Lightkeeper gives. Build a Flow: *when a button is
      pressed → dim a lamp to «Room-sensing Light: Brightness now»*. Run it, then let the
      Room-sensing Light drive that same lamp itself. The two levels must be indistinguishable. This
      is the whole argument for publishing the device value rather than the perceptual one, and the
      number will NOT match the percentage on the setup screen — that is expected, and the FAQ says
      so.
- [ ] **T149** Two devices, one change. Build *when motion is detected → set lights the Lightkeeper
      way*, pointed at a room, colour from a Circadian Light, brightness from a Room-sensing Light,
      **switch them on**. With the room off, trigger it. The lamps must come on **already** at both
      the right colour and the right level — one visible change, not three. Do the same thing with
      three built-in Homey cards for contrast: that is the stepping this card exists to remove.
- [ ] **T150** The switch is never touched unless you ask. Same card, set to **only lights already
      on**, with one lamp in the room on and the rest off. Only the lit lamp may change, and every
      dark lamp must still be dark afterwards. Then delete one of the two source devices and run the
      Flow again: **nothing at all** may be written — not the half that survived — and the app log
      must carry `Ignoring set_lights:` naming the missing device.
- [ ] **T151** Dark enough, and unknowable. **The card is registered per DEVICE** — it appears in the
      Flow editor once you have picked a Room-sensing Light, not in a global card list, and platform
      §18 has why looking for it anywhere else finds nothing. Build *when a button is pressed and «Room-sensing Light»
      is dark enough (25%) → turn a lamp on*. Confirm it fires after dark and does not in daylight.
      Then take that device's sensor away — remove the battery, or repair it onto a sensor and take
      that one away — so `/diagnostics` shows `source: "none"`, and run the Flow again in the dark.
      The condition must be **false**: the lamp stays off. True here would mean a room lighting
      itself in daylight on a flat battery, repeatedly, with nothing on screen explaining it.

### 0.6.5 — the 23 September design handoff

T166–T173 are the handoff pass: the control choice on the last screen, the per-lamp pre-stage test,
and the light-sensing screens that lost their detail step. T167 is the one that cannot be faked in a
test — it asks what YOUR integrations do, and it now switches lamps that are on OFF to ask it, which
nothing in this app did before.

- [ ] **T166** The choice, and that it sticks. Add a circadian light: the last screen must ask **How
      Lightkeeper controls your lights**, with *Keep lights updated while they're on* chosen and
      nothing unfolded, and no closing sentence. Add it, open **Repair**, and the same answer must be chosen.
      Choose *Don't change lights automatically*, save, and repair again: that must be chosen. Then add
      a Room-sensing Light: its last screen must offer exactly two answers, the first worded for
      brightness. A schedule's and a remote's last screens must offer none.
- [ ] **T167** "Test my lights", on your own lamps, some on and some off. On a Colour Curve Light's
      last screen, choose *Keep lights updated, even while off* and press **Test my {n} lights** with
      at least one target lamp ON and one OFF. Every lamp must blink once and end exactly as it started —
      on at its own brightness and colour, or off. The list must name every lamp, each either *Turns
      on in the right colour* or *Turned on when set, so it is only updated while on*, followed by
      *Tested just now · n lights back to how they were*. Report which of your lamps landed where —
      that list is the evidence, and on the reference Homey roughly half a Hue household is expected
      to be the fallback. Then repeat with **six or more** lamps: the answer must arrive, not a "did
      not respond in time" error (the test runs every lamp at once to stay inside the 20 s a screen
      waits).
- [ ] **T168** Colour on arrival, for the lamps that passed and only those. Save T167's device,
      switch the room off, wait for a tick, and switch it on at the wall. The lamps T167 listed as
      *Turns on in the right colour* must come on **already** at the curve's colour; the fallback
      lamps must come on as they were and correct themselves a second or two later. `/diagnostics` on
      the device must show `preStage: true` and `preStageLights` naming exactly the passing lamps.
- [ ] **T169** A device that pre-staged before this build stops until it is tested. Before
      installing, note a circadian or curve device whose `/diagnostics` shows `preStage: true`.
      After installing, its `preStageLights` must be `[]` and its lamps must come on as they were and
      correct themselves; Repair must open on *Keep lights updated, even while off*, untested, with
      the test button. Running the test there and saving must bring T168's behaviour back.
- [ ] **T170** *Don't change lights automatically*, chosen on the last screen. On a Colour Curve
      Light, choose it and save. For the next hour, no write from this device may reach any of its
      lamps, the tile must stay ready, and its colour rows must keep moving. A preview from
      the setup screens still writes — that is a person asking.
- [ ] **T171** Light-sensing: a flat sensor and a quiet sensor, straight to step 3. Add a
      Room-sensing Light and tap a sensor that barely changes (a cupboard, a hallway with no window):
      the tap must go straight to **How bright should the lamps be?**, with an amber *Barely changes
      all week* block inside the sensor's week and the two threshold cards filled from its own numbers.
      Next must continue. Then take the batteries out of a sensor for half a day and pick it: a red
      *has not reported for n hours* block, hatched hours, a *Nothing reported* key, and no *now* tick.
- [ ] **T173** The test is not a person, to any device. After T167, no Lightkeeper device that drives
      a tested lamp may list it as overridden. `node scripts/verify-hardware.mjs control --yes` checks
      this for the lamps in `room`; add `--house` for every room and then the whole house at once. *23 Sep 2026: the first run of it FAILED — the household's
      own Office curve filed three off spots as overridden at `light_hue` 0.1 within 200 ms of the
      test's colour write, and Repair would have done the same to the device being repaired. Fixed:
      no report on an OFF lamp is an override, on any axis (it had been `dim` only).* A lamp another
      device drives may come back from the test in THAT device's colour rather than its old one —
      that is the device applying itself at switch-on, and `control` reports it as information.
- [ ] **T172** The colour picker, on the phone. On a curve point, the picker must be five across:
      a row of whites from candlelight to bright white, a row of colours, and *Show more colours*
      folding out five more rows in place, 7px below. The blue in the second row appears again in the
      blues row, and choosing it must mark both. A curve that already used a colour must still show
      it by name after the update.

### 0.6.5 — every screen on one design system

T163–T165 are the design-system pass. Almost all of it is colour, type and shape, which a render
already proves — `npm run render:views` and `docs/design/` side by side — so these three are only the
states a render cannot enter.

- [ ] **T163** Disabled and in-flight, on the phone. Open a Light Remote's review and tap **Add
      device**: the label must become **Adding…** and the button must go grey-on-grey WITHOUT fading —
      the old opacity drop took the label under a readable contrast and faded the button's own edge
      with it. Do the same on the API-key screen (**Saving…**) and confirm a second tap during the
      round trip does nothing; that button could previously be tapped repeatedly while the first key
      was still being checked. On a circadian light's day screen, push a boundary to its limit and
      check the spent − or + greys rather than fades.
- [ ] **T164** Success is a dot. Paste a valid API key: the accepted message must be ordinary grey
      with a small green dot, not a green panel. Same on a Room-sensing Light's **Try it now**. Then
      open the Lightkeeper settings page with at least one healthy device and confirm the **ready**
      pill reads as a dot beside plain text, and that a device in trouble is the only coloured thing
      on the page.
- [ ] **T165** The settings page, which no render covers at all. Open it on the phone and check the
      whole page against `docs/design/`: card edges, the 16px corners, the button at 48px, and the
      warning colour — it carried its own amber pair until this release and now shares the pairing
      screens'.

### 0.6.5 — the setup screens redrawn, and a schedule block's colour

T157–T162 are the pairing pass for this release. Most of the redraw is colour and spacing, which a
render already proves — `npm run render:views` and the design canvas side by side — so these are
only the things a render cannot answer: what a real lamp does, what Homey's own sheet does around the
screen, and what a device that already exists does after the change.

- [ ] **T157** A block with a colour, on a lamp that can take one AND one that cannot. Add a light
      schedule over at least one colour bulb and one temperature-only bulb. On the blocks screen turn
      **Set colour too** on, pick a strongly non-white swatch (Forest or Violet), set the block to
      start a minute from now, and save. When it fires, the colour bulb must show that colour and the
      temperature-only bulb must show a plausible warmth rather than nothing at all — the derived
      fallback is the whole point, and "one lamp changed and the other did not" is the failure.
- [ ] **T158** An existing schedule is untouched. Before installing, note what a schedule paired on
      0.6.5 or earlier does at its next boundary — including any warmth it was set to. After
      installing, it must fire identically. Its blocks screen will now show the palette instead of the
      warmth slider, with **Set colour too** OFF for a block that only ever carried a warmth; that is
      correct, and turning it on is a new decision rather than a recovery of the old one.
- [ ] **T159** The schedule's colour reaches a Flow. With T157's device running inside its block,
      check **Insights** and the device tile for a colour row, and build a Flow using the schedule's
      colour tag. A device paired before this release must gain the row on first start without being
      repaired (platform §18).
- [ ] **T160** Merging two overlapping blocks. Draw two blocks that overlap, confirm the banner names
      the overlapping hours and the timeline outlines the region, then tap **Merge them into one**.
      One block must remain, spanning both, keeping the EARLIER block's brightness and colour — and
      **Next must never have been blocked** at any point. Tap **Leave them as they are** on a fresh
      overlap and confirm the two rows go away and the banner stays.
- [ ] **T161** One room open at a time, on the phone. In the light picker, open a room, then open a
      second: the first must close, and exactly ONE card may ever carry the violet border. Every
      other room must be one line with its light count. Do the same on a Room-sensing Light's sensor
      screen — one room open, the rest one line each showing a sensor count or **none**, and the
      rooms with none not tappable. Then type in the light picker's search box: while a search is
      running several rooms may open, and NONE of them may wear the border.

      **Scroll down to a room near the bottom of the list before opening it.** The screen must jump
      back to the top, because the room that opens renders ABOVE the list it was tapped in — without
      the jump the only visible change is the row vanishing from under the finger, which reads as
      having closed something. Closing a room must NOT move the page.
- [ ] **T162** Following the sun, on the phone. Add a Room-sensing Light and choose **The sun**. Step
      3 must draw the four shapes AND, under them, a card naming when this room gets its light, with a
      tick showing where the sun is right now and the current time on it. Check it at two different
      times of day: the tick must move. On a Homey that has never been told where it is, that card
      must be absent rather than empty.

### 0.6.5 — the tenth job on a remote button

T152–T156 are all the same new screen pair, and every one of them needs a phone AND at least one
other Lightkeeper device to take a value from. Pair a circadian light and a Room-sensing Light first
if you do not already have them; the job does not appear at all before that, which is T152.

- [ ] **T152** The job appears, and only when it can. On a Homey with **no** circadian light, Colour
      Curve Light, schedule or Room-sensing Light, add a Light Remote and open any button: the
      **On – with Lightkeeper** card must be absent and the grid must show its usual nine. Add a
      circadian light, then open the button again — the card is there now, above the grid, full
      width. A card offering two pickers onto two empty lists is the thing this withholding exists
      to prevent, so seeing it early is the failure.
- [ ] **T153** The two pickers, and what they show. Tap the card: it tints, and three rows unfold —
      colour and warmth, brightness, and the press-again switch, which starts ON. Tap **Colour and
      warmth**: the list must offer only your circadian lights and Colour Curve Lights, each with a
      **swatch of what it is producing at this moment** and a subtitle naming its device type and
      room. Tap **Brightness**: the list must be longer — schedules and Room-sensing Lights as well
      — with a bar and a percentage each. A Room-sensing Light appearing in the COLOUR list is a
      defect: it publishes no colour and no warmth at all.
- [ ] **T154** The percentage is the one the setup screen used. Note what a curve's own brightness
      slider says, then read that curve's row on the brightness picker. They must agree. Lightkeeper
      stores brightness perceptually and sends it the way a lamp is addressed, and the two differ by
      a lot — 55% on the slider is sent as 26% — so a picker drawing the sent number would put two
      irreconcilable percentages two screens apart.
- [ ] **T155** One press, one change. Finish the button with a curve for the colour and a
      Room-sensing Light for the brightness, switch the room OFF, and press the real button. The
      lamps must come on **already** at both values — no visible arrival-then-correction, which is
      the whole difference between this and three built-in Flow cards. Press again: they must go
      off. Turn the press-again switch off, repair, and confirm a second press now re-applies the
      values instead.
- [ ] **T156** A setup that is gone. With the button working, DELETE the circadian light it takes
      its colour from, then press the button. The lamps must still come on — at whatever they were,
      with no colour — and `npx homey app log` must name the missing device id. Nothing at all
      happening is the failure: a press that does nothing is indistinguishable from a broken remote,
      which is why this degrades rather than refusing the way the Flow card does.

### 0.6.0 — every pairing screen redrawn, and four engines reshaped under them

- [ ] **T112** Pair one of each of the five device types by hand, end to end, on the phone. Each
      one opens with an intro naming what it will ask, then numbered steps, then a review. Every
      row on the review that carries a chevron jumps back to the step that owns it, and coming
      back forward keeps what you had already chosen. Report any screen whose wording or layout
      reads wrong — this is the only pass in which a person sees them at the size they ship at.
- [ ] **T113** The credential screen's two behaviours, in order. With **no** key stored, add a
      Light Remote: the key screen appears after the intro and before step 1, and refuses to
      go on until a key is accepted. Then add a **second** Light Remote: it must pass straight
      through with no visible flash of the form. This is the whole argument for moving the screen
      to the front, and the flash is the one thing that would undo it.
- [ ] **T114** The circadian day strip, which is the only drag target in the app. A horizontal
      drag on it must move the boundary and **not** scroll the pairing sheet underneath. If the
      sheet moves, the fix is `touch-action: none` on the strip. Check the sunrise and sunset
      marks against the Homey's own sunrise and sunset for today — they must agree to the minute.
      Then step a boundary to each of its ends: it must stop rather than crossing the other zone.
- [ ] **T115** A circadian light with **no** location set on the Homey (Homey settings →
      Location, cleared). The day screen must say it is falling back to fixed times rather than
      drawing marks it cannot place, and the device must still run. Put the location back
      afterwards.
- [ ] **T116** The sensor week, on real Insights data. Add a Room-sensing Light and open a sensor's
      detail screen: the grid must show seven rows with a visible night and day, a scale carrying
      the sensor's own low and high, and a verdict sentence with numbers in it. Do it for a sensor
      you know to be **frozen** as well — it must say so and name the date it stopped. If the grid
      is empty for a sensor that plainly has history, the Insights manager did not connect; the app
      log says so and the screen falls back to the defaults rather than failing.
- [ ] **T118** Two overlapping schedule blocks over the same lights. The screen must draw the
      overlap and say the later block wins, and must **not** refuse the second block or block
      Next. Then leave the device running across both boundaries and confirm the lamps do what the
      screen promised.
- [ ] **T119** The two new controller jobs, on real lamps: **a set brightness** and **step through
      warm and cool**. Assign each to a button, use Test on the job screen, then press the real
      button. The brightness job must land on the value you chose, and the temperature job must
      advance one step per press rather than jumping to an end.
- [ ] **T120** "Select all" in a room, on the light picker. Tick every light in one room and
      nothing elsewhere: the review must say the device follows the ROOM. Save it, then add a lamp
      to that room in Homey and confirm the device picks it up with no repair. Untick one light
      instead and the review must say it follows named lights.
- [ ] **T121** The clean slate. Any Lightkeeper device paired before this build must come up
      **unavailable with a message**, not silently broken and not quietly reset — there are no
      migrations in this release on purpose. Delete and re-add it, and confirm the new one works.
- [ ] **T122** **Count the Next buttons.** On every numbered step of every flow there must be
      exactly ONE way forward — Homey's own, at the bottom of the sheet. Scroll each step to the
      end and confirm there is no second full-width button below the content. The two screens that
      DO carry their own are the review (`Add device`) and the key screen (`Save and continue`),
      and on both of those Homey draws none of its own. This is the line the whole pass exists
      for: the duplicate was invisible in every render taken without Homey's chrome around it.
- [ ] **T123** **The curve chart with brightness OFF**, which is the default. Add a Colour Curve
      Light and look at step 2 before touching anything: the point handles must sit inside the
      chart, not over the heading above it, and the `Full` / `Off` captions must be absent — there
      is no axis to label while every bar is full height. Then switch brightness on for one point
      and confirm the gutter appears and the bars take their heights.
- [ ] **T124** **Selected state, on the four screens that have one.** The circadian day, the
      curve, a schedule block and the daylight response each open one card out of a list. On the
      phone, the open card must be visibly bordered in the app's own violet — not the hairline
      every other card has — so that tapping a row in the list below and looking up answers
      "which of these am I editing". Check the schedule timeline too: the block being edited is
      taller and haloed, not merely a darker shade of the same lavender.
- [ ] **T125** **The small type, at the size it ships at.** A CSS shorthand that silently dropped
      was rendering seven controls at 16px regular instead of the 12–14px they are written at, and
      a desk monitor forgives that where a phone does not. Look at: the `−` and `+` on the
      circadian day and curve steppers, the schedule's seven day chips, the HOUR/MINUTE captions,
      both dashed `Add a …` buttons and the two `Remove this …` links. Report anything that reads
      oversized, mis-weighted, or out of proportion with the row it sits in.
- [ ] **T174** **One remote, two different sets of lights.** Pair a Light Remote over three or more
      lamps. Give the top button a job aimed at ALL of them and the bottom button the same job aimed
      at ONE, using the checklist under "To". The buttons list must say which lights each drives —
      "all three" against one row and the lamp's own name against the other — and then press the two
      real buttons: exactly the named lamps may move, and nothing else in the room. Then go back to
      step 2, untick the lamp the bottom button named, and return: that row must have been re-aimed
      to all of them rather than left pointing at a light the device no longer has.
- [ ] **T175** **The colour job, on a lamp that can take a colour.** Assign "Set colour", pick a
      colour, and use Test — the lamp must land on that colour, from colour mode or from white.
      Check the nine tiles on a set of lamps with NO colour support as well: the colour tile must be
      absent rather than present and dead, and on lamps with no warmth the two warmth tiles too. If
      you have a button still set to "step through warm and cool" from an earlier build, open it:
      the tile must be there and selected, and the button must go on working.
- [ ] **T176** **The buttons screen's rows, on the phone and nowhere else.** Open step 3 of a
      Light Remote and look at the gesture names. Each one is plain text over its own second line —
      "Top" above "Pressed" — on the card's white, with no pill, no box and no tint behind it. It
      shipped drawing every name inside the pairing container's own grey button pill, because the
      row called that element `.button` and the container styles `.button` itself. No render can
      show this: a view rendered alone on a white page has none of the container's CSS in the
      document with it. While you are there, check the value on the right — a job in dark ink,
      "Not set" a step lighter — and the second line under each name at its own smaller size. Each
      row opens with a mark: filled on a button that has a job, an empty ring on one that has not,
      and the unset rows must read as quieter than the set ones rather than as warnings. Press a
      real button and watch the row it belongs to: it must be scrolled to AND visibly tinted for
      about a second.

- [ ] **T126** **The colour swatches, on a phone screen in daylight.** Open a Colour Curve Light's
      step 2 and confirm the eight featured colours are eight distinguishable colours — in
      particular that "Neutral white" and "Cool white" do not read as two identical greys. Fold the
      other sixteen out and confirm the same. Then pick one and check the chosen swatch's ring is
      visible on a pale colour as well as on a saturated one.

**0.6.0, the section before that — what a week of real evidence found, and the five fixes that came
out of it.**

Unusually, these lines are not written from first principles: every one of them re-runs a
behaviour that a 3.83-day recording on this same Homey caught getting it wrong — an override that
never expired, 296 of 327 overrides raised by a `dim 0` report a median 29.9 s ahead of the lamp's
own `onoff`, a tolerance that failed at exactly 0.03, and a daylight loop that ran away 95 times
with nothing saying so. That makes T107–T111 the priority of this pass — they are the only proof
that the integrations which produced those findings now behave.

T98–T106 below were partly run on 9 September, and their boxes record that run. They and T91–T97
all belong to 0.6.0 too: the intermediate version numbers those lines were
written under were folded away before anything was published. Nothing is renumbered — a test
number is never reused.

- [ ] **T107** The one that matters most. Find a lamp that does not hold what it is sent — the
      recording's did, reverting to its own `dim 0.41` / `light_temperature 0.83` about ninety
      seconds after every write. Point a circadian light at it and leave it on for five hours.
      Within the first two minutes its tile may show the lamp as overridden; **after four hours
      control must resume by itself**, the export must carry an `override_cleared` with
      `reason: 'expired'`, and a write to that lamp must follow on the same pass. If no such lamp
      is to hand, dim one by hand from the Homey app and leave it: the same four hours apply.
      Before the fix this device did nothing for 88 of 93 hours while reporting `ready`.
- [ ] **T108** Switch a lamp belonging to a Room-sensing Light off, from the Homey app or at the
      wall, and leave the device alone for a minute. The tile must **not** show it as overridden at
      any point, and the export must carry `report_ignored` with `reason: 'dim_zero'` rather than an
      `override`. Repeat on each integration you own: the defect was an integration reporting `dim
      0` a median of 29.9 s ahead of its own `onoff: false`, so the ordering is the thing under test
      and it differs per bridge.
- [ ] **T109** Start a recording and leave a circadian light running across the point where its
      warmth crosses zero — the far end of the coolest anchor. Export, and confirm the analysis
      reports **`malformed: 0`**. This is the only end-to-end check on the redaction fix; the
      recording that found it had 93 unreadable records and `dropped: 0`. While the archive is
      open, re-confirm T100's redaction search: both keys' leading characters still absent.
- [ ] **T110** A Room-sensing Light whose sensor sits in the same room as its lamps, configured with
      the bright end higher than the dark end. Switch its lamps on and watch for ten minutes. The
      device must move to **partial** with the "brightening their own sensor" message once the
      climb has been observed five times, and `feedbackObservations` must be non-zero in the
      export. Then move the sensor where it cannot see those lamps, repair the device, and confirm
      it stays `ready` — the false-alarm half is as important as the detection.
- [ ] **T111** `node scripts/evidence.mjs analyze` on any archive must no longer report
      `maxRssBytes`. Read the footprint with `node scripts/verify-hardware.mjs memory` instead and
      confirm it is the number the app-profiling dashboard shows, against the 30 MB guideline.

**T98–T101 are the recorder's smoke test, and it is the one thing in this list that cannot be
skipped.** Everything the recorder promises rests on two assumptions no unit test can reach: that
`/userdata` and `homey.settings` BOTH survive a plain `homey app install`, and that the archive is
not readable without the key. If either is wrong, a household runs for a week and has nothing, or
has something it should not.

- [x] **T98** `npx homey app install`, then `node scripts/verify-hardware.mjs memory` for a
      baseline reading. Press **Start seven-day recording** in app settings. After sixty seconds
      `node scripts/evidence.mjs status` reports `recording`, at least three records, `bytes`
      above zero and a `lastFlushAt`. The settings page does not poll, so press **Refresh
      recording status** rather than waiting for the number to move on its own.
- [x] **T99** Restart the app — or reinstall the SAME build, which is the case that matters.
      `status` reports the same `id` and the same `endsAt`, with a grown record count. Then
      `export` and confirm the archive carries **`app_boot` with a fresh `bootId` under the same
      `runId`**, and `recoveredTailBytes: 0`. This is the only proof that `/userdata` AND settings
      both survive a plain install, which the whole feature assumes. **A `--clean` install is
      expected to lose the run; do not use one here.**
      *Corrected 9 September: this line originally asked for `app_shutdown` followed by `app_boot`.
      `app_shutdown` never arrives — `onUninit`'s `await` does not finish on this platform
      (§17) — so the boot record written on the way UP is what proves the survival, and a
      teardown record must not be load-bearing.*
- [x] **T100** `node scripts/evidence.mjs note "smoke"`, then `export` while recording continues.
      `analyze` reports one observation. Search the export for the leading characters of BOTH keys
      and for every device and zone name you recognise: all must be absent, and there should be no
      20-plus-character hex run anywhere. Fetch
      `http://<homey>/app/<id>/userdata/lightkeeper-evidence/<id>.enc` unauthenticated and confirm
      what comes back is the `{iv, tag, data}` envelope and nothing legible.
      *Corrected 9 September on two counts. The repo's second key is deliberately `homey.flow`-scoped
      — it exists to test the app's own Flow credential — so it cannot reach the app Web API at all
      and returns `Missing Scopes`; exporting with a second GENERAL key remains untested. And the
      file IS served unauthenticated (200, not a 401): §17 has the measurement. That makes the
      cipher load-bearing rather than defence in depth, which is why the check is now "nothing
      legible" rather than "it is ciphertext".*
- [x] **T101** `verify-hardware.mjs memory` again after ten minutes of recording: the delta must
      be under 3 MB. Then `stop`, `clear <id>`, and `status` reports `idle` — and confirm the `.enc`
      file is gone from `/userdata` (the unauthenticated URL above should 404). Do the same from the
      settings page's **Discard archive** button and confirm **Start** becomes available again.
      *The 9 September run exercised the CLI path only, not the settings page.*
- [ ] **T102** Cut one lamp of a three-lamp circadian or Room-sensing Light at the wall and leave
      it. Within a few minutes the tile must stop saying everything is well and report the lamp.
      Switch it back on: the tile returns to normal within two ticks. This is the failure streak
      finally reaching the device, and the wall switch is the only way to produce it — a lamp cut at
      the wall stays `available: true` (platform §6), so nothing else changes.
- [ ] **T103** With a controller whose Flows are healthy, edit one generated Flow in the Flow
      editor so it reads as user-edited, then switch one of its lamps off at the wall. The tile
      must say "open repair" and KEEP saying it — not swap to a lamp count, and not become
      available again. Then remove the API key: the tile must change to the credential message.
      Paste a working key back: the repair prompt must return, not `ready`.
- [x] **T104** In a room containing a dimmable bulb, a lamp on a smart plug, an ordinary switched
      socket and a non-light appliance that happens to have `onoff`, run the light picker. It must
      offer the first two and not the last two. **This reverses an earlier deliberate decision
      that `onoff` was the whole rule, so confirm the new behaviour is what is wanted before
      relying on it.**
- [ ] **T105** Map a single control to Hold → Brighter and nothing else. Press and hold, then
      release. The ramp must start on the hold and STOP on the release — not run to the ten-second
      hard stop. Then give that mapping a per-light target and repeat: only that lamp may move.
- [ ] **T106** With a circadian light and a Room-sensing Light both running, kill the Homey's socket
      (pull its network briefly, or restart the router). Once it is back, toggle a lamp at the
      wall and change a lux sensor's reading. Both must reach the app without restarting it, and
      `getDiagnostics` must not show two clients' worth of subscriptions.

- [ ] **T91** Configure a schedule, a circadian light and a Colour Curve Light with a lux sensor,
      without a standalone Room-sensing Light using it. Close pairing completely, change the
      sensor's reading, and verify the curve devices follow it and the schedule uses it at its next
      boundary. Restart Lightkeeper and repeat. The source should remain the sensor, not the sky or
      fallback.
- [ ] **T92** Configure two devices with the same sensor. Pause/resume and remove one device;
      the remaining device must continue receiving readings. Open two previews and close one;
      the other must continue. Close both and confirm no unowned sensor remains watched.
- [ ] **T93** On a test setup with a controllable temporary API failure, interrupt sensor
      subscription during startup. Restore connectivity and confirm recovery within one minute
      without a restart. A sensor that failed to subscribe must not be used as a frozen input.
- [ ] **T94** With a lit lamp following daylight or a curve, request a brightness update and
      immediately switch the lamp off. Repeat across the household's integrations. Commands not
      yet dispatched must be cancelled. Note integration echo delays: a command already sent to
      Homey cannot be recalled, and an unreported off event cannot yet be observed by the app.
- [ ] **T95** Move a lamp out of a controlled zone while changes are pending. Confirm no further
      commands are sent after removal is processed, and switching the lamp on does not trigger
      the old device. Re-add it and confirm normal control resumes.
- [ ] **T96** Using a disposable test device and controlled startup failure, fail startup after
      subscriptions are acquired. Confirm the failed device has no active listeners or sensor
      claims and does not respond to power events. Repair successfully and confirm one response.
- [ ] **T97** Using a disposable test device and injected storage failure, save changed settings.
      Confirm failure restores the previous configuration, including after restart. Repeat with
      first setup and failed recovery: no candidate should keep controlling lights. Do not fill
      or damage the Homey's actual storage to induce this failure.

**And the memory work, which changed what T59 and T60 mean.**

Read [§15's "Where it stops, and what was established by trying"](homey-platform.md#15-homey-api-caches-every-getall-result-forever)
before running these. The short version: on 14 September 2026 the unmodified 9 September build was
reinstalled beside HEAD on the same Homey and measured the same, so **T59's number is a property of
the machine rather than of this app**, and three restarts of one build spanned 71.4–80.1 MB.

- [ ] **T127** Take T59 **three times**, restarting the app between each, and report all three.
      A single reading cannot distinguish a 5 MB regression from noise on this hardware. Report the
      spread, not the best one.
- [ ] **T128** Before believing any of them, read the machine: `system.getMemoryInfo`'s `free` and
      `swap`, and the `types` map. A Homey with 10.6% free memory and 459 MB of swap in use — which
      is what the reference Homey was on 14 September — reports app PSS that reflects what the
      kernel has reclaimed as much as what the app holds. If `free` is under about 15%, say so
      alongside the number or it will be read as a regression later.
- [ ] **T129** `GET /diagnostics` now carries `heap`. Confirm it answers, and record `heapUsed`,
      the `spaces` split and the three `marks`. Expected on a freshly restarted app with no
      devices: `modules-loaded` ≈ 8.8 MB, `onInit-end` ≈ 12.8 MB, settled ≈ 15.2 MB, with
      `old_space` the largest space. **This is the only reading that can tell retention from a
      parse**, so a jump in `old_space` between two builds is a real finding where a jump in PSS
      is not.
- [ ] **T130** Confirm `heap.unavailable` still names exactly the two readings the sandbox refuses
      — `/proc/self/statm` with `ENOENT`, and nothing else. If `rss` starts answering, a firmware
      has mounted `/proc` and §17 needs rewriting. Ignore `maxRss`: it is inherited from the
      app-runner parent and reads identically across restarts and reinstalls.
- [ ] **T131** Pair a Room-sensing Light and open its sensor screen twice, a minute apart, on a
      sensor whose lux has changed in between. The week behind the thresholds must redraw with the
      newer reading — the Insights read now opts out of `homey-api`'s cache, which was both a
      retention leak and a stale screen.
- [ ] **T132** With a controller or Colour Curve Light running, force a re-subscribe (rename a zone,
      or add and remove a light from the target set) and confirm the lights keep responding. The
      subscribe path now reads its device uncached so that `homey-api` does not queue a whole-Homey
      device refresh behind every re-subscribe; a regression here shows as lights that stop
      following after a catalogue change.
- [ ] **T133** Run `npm run render:views` and then `npx homey app install`. The archive must not
      grow by the size of `.views/`. Report the archive size the CLI prints — it was 11.6 MB with
      826 files on 14 September.
- [ ] **T134** The three renamed device types, on a Homey that already has devices of each paired
      under the OLD names. **Devices → Add → Lightkeeper** must list **Light Remote**, **Colour
      Curve Light** and **Room-sensing Light** beside the unchanged **Circadian light** and **Light
      schedule**. The already-paired devices must keep the names their owner gave them, stay
      available, and keep driving their lights — the rename touches no driver id, no store key and
      no Flow, so a device that goes unavailable here means something else moved with it. Check the
      app's settings page too: the first section is headed **Light Remotes**, and a device that is
      mid-repair says "this device needs repair" rather than naming a type it is not.

### Last run — 24 November 2026, firmware 13.5.5, app 1.1.0 (`6dccfca`, launch build)

**108 OK, 0 failed, 2 skipped** on `full --yes` (without `--house`, so `control` tested the Office
test room only), against `6dccfca` as installed. The two skips are the same as last time and are
this house, not the app: **T149** and **T180**. A plain `install` came back with
`credential: present=true valid=true` and all twelve of the owner's devices running.

**T208 OK.** Before anything was changed, the Porch schedule's Settings read
`confirmOn: false` and the digest said `check that lights came on: off`. Ticking it through the
device-settings API restarted the runtime inside its morning block. Catch-up re-sent "on" and
armed a check, and the 20 s look found all four Tuya lamps on: `all_on`, 0 resends.
**T209–T211 not run**: they need a lamp unplugged across a boundary. The case they stand for is
already in this house's history: 16 `onoff` writes refused by `com.tuya2` with *"Could not
refresh token"* between 19 and 23 November, one or two lamps per boundary, each of them fine at the
next. That is what the option exists to resend.

### Last run — 25 October 2026, firmware 13.5.3, app 1.0.0 (`df878ef` + this run's fixes, launch build)

**122 OK, 0 failed, 2 skipped** on `full --yes --house`, against `df878ef` as installed. The two
skips are this house, not the app: **T149** wants a dimmable lamp in Office that none of the
owner's devices drives, and Office has none; **T180** needs a Homey with no Flow-owning device
left. `control --house` tested **29 lamps in seven rooms**, then all 29 at once in 6.4 s — 19 stay
off when set, 10 fall back. All four motion sensors in the house were judged usable (T171).

**T204 OK, T205 OK.** A plain `install` (no `× Missing File` this time) came back with
`credential: present=true valid=true` and no evidence recorder, and all eleven of the owner's
devices returned in exactly the state they held before — eight `ready` or deliberately disabled,
the Porch schedule and Porch Room-sensing Light `partial` for the reason below, before and after.

`memory`: **60.9 MB PSS** at **9.0% free, 538 MB swap**, 66.3 MB after the pass; app heap 29.2 MB
of 70 MB, 10.1 MB of it at modules-loaded. A reading about this Homey this hour (platform §15).

Firmware is **13.5.3**, up from 13.5.0. Nothing in `docs/homey-platform.md` was re-derived.

**Then again on homey-api 3.21.0 (dependabot), the same afternoon: 122 OK, 0 failed, the same two
skips.** That is the pass step 5 of the release checklist asks for before a `homey-api` bump is
taken, and it is why the pin moved. T35-T41 matter most here, because 3.21.0 changed the shape of a
non-JSON error and those lines walk every credential failure the app classifies. `memory`: 48.3 MB
PSS at 10.7% free, heap 20.8 MB — lower than the morning's reading, and not comparable with it:
different hour, and a restart between.

**And once more that evening, on the build that retires the brightness scale — in three rooms
only.** Office ran `full --yes` (107 OK), and Dining room and Porch ran `pair control flowcards
teardown`; the household asked for those three rooms and no others, and the whole-house run started
first was stopped. Killed mid-pass, the script's undo stack did **not** run on Windows: its five
`[verify]` devices were left driving Office lamps until `teardown --yes` removed them. Read a killed
pass as needing that, every time.

The migration crossed on the household's own devices with nothing visible (T206, by the numbers):
all five Room-sensing Lights' ends came back as exactly `p^2.2` to a thousandth (Dining room 0.438 → 0.163,
0.907 → 0.807), the Porch lamps held 0.07 through the install, no override was raised, and
diagnostics say `brightness: dim_0_1`. The curves and circadian lights follow no brightness, so had
nothing to convert. T207 is still a person's: the lamp's own slider against the curve's 50%.

Three script defects, all fixed, none the app's:

1. **The lamp chooser picked a plug.** The app's light picker offers anything with `onoff`, and in
   Dining room the pass handed "Wall plug" to its remote and its Room-sensing Light. Nothing was written
   to it that run — the Room-sensing Light came up `needs_repair` on a lamp that cannot dim, and no
   step that switches lights ran — but `bridge` would have switched an appliance. `chooseLamps` now
   takes only lamps with `dim`. The same plug is why T151 met an answer it could not read: the
   condition threw, and `conditionResult` now reports a thrown card as a failure with its message.
2. **T169 failed a device paired that afternoon.** It read every device of yours with pre-staging
   chosen as one carried across from before the per-lamp test, and "Porch circadian" had
   been tested and had proved its three lamps. A non-empty `preStageLights` is evidence the test ran;
   only an empty one is the state T169 checks.
3. **T167 read a light group as not put back.** "Ceiling lamp (Dining room)" is a group of Lamp 1 and
   2, which Dining room circadian took at switch-on; the excuse looked for an owner of the group's own id.
   It now looks through the group to its members, as `chooseLamps` already did.

Dining room again with all three fixed: **45 OK, 0 failed, 2 skipped** (T149 and T180, the house).

**1. "Test my lights" left three Tuya bulbs at its own warmth — and they are the lights it passes.**
The pass's T167 said every lamp was back "except where another device drives it", and excused the
three Porch bulbs (`com.tuya2`) as their Room-sensing Light "doing its job at switch-on". A
Room-sensing Light writes only `dim`; what had moved was `light_temperature`, 1.000 → 0.210, the
test's own value. Reproduced by hand on one bulb: it keeps a warmth written while off — which is
why it passes the test — and applies it a few hundred ms **after** acking the switch-on, over
whatever arrives in between. A warmth sent 0 or 300 ms after the ack was lost every time; 600, 1000
and 2500 ms all landed. `restoreLamp` now waits `RESTORE_SETTLE_MS` (1 s) after switching a lamp
back on, and the re-run on this build left all three where they were found — checked against a
starting warmth of 1.0, because at 0.21 the test's own value would have hidden the bug.
`probe-lights.mjs` had the same race in its own restore (`RESTORE_FAILED light_temperature
1.000 → 0.500` on one bulb) and waits the same second now; verified on that bulb. And the hardware
script now excuses drift only on an axis the owning device can write, which is what hid this.

**2. A Room-sensing Light wrote to an offline lamp once a minute, all morning.** "Light 1"
(Porch, Tuya) is unavailable in Homey. Its Room-sensing Light sent it a `dim` every tick, each
refused by Homey in ~10 ms with "This device is currently unavailable." — 388 refusals had pushed
every real write out of the device's 30-entry write log. The curve-driven types and the Room-sensing
Light now pass over a lamp Homey marks unavailable (status `unavailable` in a pass's targets) and
write to it the moment it returns, because availability is in the target fingerprint. The device
stays `partial`, "1 of 4 lights unavailable", which is true.

**Probe, four lamps per integration (Hue and Tuya; 66 OK, 0 failed).** Tuya bulbs stage a `dim`
written while off and stay off (`OFF_DIM_STAYS_OFF`) — the opposite of Hue, where a `dim` turns
the lamp on. Nothing in the app depends on that: no engine writes a `dim` to a lamp that is off,
and `impliesOn`'s fallback sends the second write that finding names. Those findings came out
`inconclusive` because the household's Porch Room-sensing Light took the bulbs' brightness back
each time the probe switched them on, which is that device working. `--driver` was documented as
repeatable and kept only the first value; it keeps all of them now. The probe was deliberately
NOT run with `--all`: that selection includes nine devices that are not lamps — the NAS, the
dishwasher, plugs, a tablet — and the probe switches each one off for twenty seconds.

**What a run does to a household, recorded so the next one plans for it.** The install's catch-up
switched the Porch lamps back on inside their window, after
somebody had switched them off — designed behaviour, and one a restart repeats. The schedule's
off then failed on one bulb ("Could not refresh token", the Tuya integration's own) and a
boundary write is never retried, so that bulb stayed on until put back by hand. The trigger-card
catalogue was read **7.5 times an hour** through a probe's worth of device updates, against 28.6 on
the build before `b888042`; both reads were the pass pairing its own remotes.

Not answered by this run, because none of it is machine-answerable: **T3, T9–T11, T53, T54**, and
the 0.6.6, 0.6.5 and 0.6.0 blocks above — those were covered by testing by hand.

### Last run — 22 September 2026, firmware 13.5.0, app 0.6.5 (`ee09fa6`, launch build)

**75 OK, 0 failed, 0 skipped**, in **Office**, after four earlier runs the same morning that failed
between one and two lines each. **Every one of those failures was the script, not the app** — three
distinct defects in the harness, all now fixed, all with the evidence written into the code that
carries them. A run before those fixes is not comparable with one after.

`memory`: **59.2 MB PSS** on a Homey at **7.3% free with 529 MB of swap in use**, so read it as a
reading about that Homey that hour (platform §15). App heap 23.9 MB of a 70 MB limit, 8.9 MB of it
spent importing modules before `onInit`.

**1. A hand-set value inside the restore window is the lamp's, and the script was standing in for a
person there.** T25 failed, then passed, then failed on both device types — the signature of a race.
`/diagnostics` named it exactly: `report_ignored … light_temperature 0.51 reason power_restore`,
**14.0 s** after the lamp came on, against a `POWER_RESTORE_MS` of 15 s. T25 runs straight after the
power cycle T24 and T29 need, so it was setting a value by hand inside the window the app reserves
for the lamp's own restore — and because a Hue bulb reports only on change, no second report ever
came and the override was never raised. **The app did exactly what it documents.** The allowance is
new in 0.6.5, which is why T25 passed on 2 September and not now.
`HAND_SET_AFTER_POWER_ON_MS` waits it out.

**2. A Homey light GROUP is invisible overlap, and it had this pass fighting itself.** T24 and T29
kept reporting a lamp that "did not take" a value. `Ceiling lamp (Office)` is a **group of Spot C, L
and R**; `Ceiling lamp (Dining room)` is a **group of Lamp 1 and Lamp 2** — ordinary devices with
their own ids, whose membership lives only in `settings.deviceIds`. The chooser picked by index and
handed the group to one device type and a member to another, so two devices this pass built wrote
different colours to one bulb all run. The tell is in the read-back: `light_saturation` 0.512
written **at hue 0.11** and 0.400 read **at hue 0.36**, which is not a value this pass ever sent.
`lampOverlaps()` now expands group membership both ways, the chooser takes lamps that do not share
bulbs, and both the sharing and the shortfall are reported as INFO lines rather than discovered
later as a failure.

**3. A sleeping remote is not a device that failed to start.** All three BILRESA scroll wheels went
`available: false` — *"Device is not responding"* — part way through the morning, having answered an
hour earlier. Their controllers correctly went `needs_repair` and said *"Homey reports that this
remote is unavailable."* T32 (everything available after a restart) and T38 (every Flow owner in
`needs_credential`) both assert over all Flow-owning devices at once, so a sleeping remote broke them
by being right: `needs_repair` outranks `needs_credential`, worst wins. `controllersWithASleepingRemote()`
excuses exactly that and names the remote.

**What the pass cannot answer in this house, and now says so.** Every lamp in Office and Dining room is
already driven by a Lightkeeper device the owner paired, and each room has only **three** lamps that
do not share bulbs with each other. So T24 and T29 are asking whether a lamp holds a value two
devices are writing. They passed on the final run; when they do not, the INFO line above is what
makes the difference between a contest and a defect readable. Disabling the owner's own Dining room or
Office devices for the length of a run is the only way to make those two lines unconditional.

Firmware is **13.5.0** proper now, up from the 13.5.0-rc.4 the pins were last justified against.
Nothing in `docs/homey-platform.md` was re-derived this run.

Left for a person, none of it machine-answerable: **T3, T9–T11, T54**, the whole of the 0.6.5 blocks
(**T135–T165**) and the 0.6.0 block (**T112** onward). T53 was run — 28 screens to `.views/` — and
the comparison against `docs/design/` was done in the design pass that produced `ee09fa6`.

### Last run — 13 September 2026 (evening), firmware 13.5.0, app 0.6.0 + the pairing rewrite

Run **twice**, in **Office** and then in **Dining room**, because the pass takes its test lamps from one
room and the two rooms have different integrations behind them. Both runs: **72 OK, 1 failed,
0 skipped.**

**The one failure is the clean slate, and it is the designed behaviour** — T121, confirmed on
hardware. 0.6.0 resets all five migration chains rather than extending them, so the four devices
this Homey already had come up unavailable with *"This device was set up by a newer version of
Lightkeeper"*. `runMigrationChain` refuses a plan whose `schemaVersion` is newer than it can read
and `DeviceLifecycle` quarantines on that, which is exactly what a stored plan from before the
rewrite should do. They need deleting and re-adding by hand; nothing else recovers them, and
nothing about them is broken in a way a fix would help.

**The pass found two real defects, and neither was reachable any other way.**

- **`catalog.devices()` and `catalog.getDevice()` are not methods.** They are `allDevices()` and
  `device()`. Six call sites across three drivers, all added by the pairing rewrite, all invisible
  to `tsc`, to the suite and to `validate` — because every driver's `private get app()` was typed
  `any`, so `this.app.catalog.anything()` compiled. On hardware they threw the moment a real screen
  asked: the Room-sensing Light's sensor picker could not list a single sensor. Fixed, and the
  accessor is now typed `LightkeeperApp` — `lib/app-contract.ts` was written for exactly this and
  the drivers had never used it. Typing it immediately caught a second one: `applyReattach` passed a
  possibly-`undefined` device into `discover()`, which would have re-attached a controller to an
  empty event surface and left it with no mappings.
- **Two warmth sliders ran backwards** — found in the render comparison rather than here, but it is
  the same class: the job editor and the schedule block placed the knob at the raw `warmth`, where
  1 is the warmest end (platform §6), on a track that runs candlelight-left to daylight-right.

**Three lines in the script itself were stale**, which is what a pass that drives pair sessions over
the Web API is for (platform §14): `getEnds`/`setEnds` became `getDay`/`setDay`, `getDaylight`
became `getResponse` with `sensor` rather than `sensors`, and **T15 asserted the opposite of the
new behaviour** — it required the later of an overlapping pair to be dropped, and 0.6.0 deliberately
keeps both and reports the clash. A bare array also does not survive `emitPairingEvent` intact (it
arrives as an object with numeric keys), so the schedule builder now sends `{ entries, days }`, the
shape the screen sends. `POST /schedules/:id/entries` gained `days` and `overlaps` to match.

**T60: 84.2 MB in Office, 82.5 MB in Dining room**, against the 100 MB ceiling and Homey's 30 MB
guideline. In range of the 80.8 / 90.1 MB readings from this same house earlier the same day —
compare a reading only with one from the same house.

Left for a person, all of them on a phone: T3, T9–T11, T54, and the new
T112–T126 in [This release](#4-this-release). T122–T126 were added after that run — they came out
of holding every screen against a re-export of the design canvas WITH Homey's own chrome in the
picture, which is the one thing `render:views` had never drawn.

### Last run — 13 September 2026, Homey Pro 2023, firmware 13.5.0, app 0.6.0

`full --yes`: **72 OK, 2 failed, 0 skipped**, plus a whole-house `probe-lights.mjs` run. Both
failures were T59 and T60, and both are the memory reading — **every functional line passed**,
including the two the rejoin checks exist for (a lamp taken over by hand and given back on a power
cycle, on both a circadian and a Colour Curve Light), the credential removal and recovery, and a
teardown that left the four devices of this Homey's own untouched.

**T59/T60: the footprint doubled, and it is not this app's code.** 71.8 MB at the start of the pass
and 90.1 MB at the end, against a 50 MB ceiling — where the same line read 36.6 MB on a fresh install
four days earlier. So it was A/B'd rather than explained: the 9 September build (`09e120a`) and the
13 September build were installed one after the other, against the same four devices, each measured
after a restart. **67.5 MB and 68.2 MB.** Identical within noise. A steady leak was ruled out (no per-tick
growth at either size: both rise in steps over the first hour and then hold — four devices settled
at 75.1 MB and moved 1.0 MB across fifteen idle minutes), retention coming back was ruled out (three catalogue-reading passes moved it
0.2 MB), and `/diagnostics` was ruled out (ten calls cost nothing). What in the house moved was **not**
identified. The ceiling is now 100 MB and the line says what it can and cannot know; platform §15 has
the tables. **The app remains substantially over Homey's 30 MB guideline — that is unchanged, known,
and the lever for it is still incremental parsing.**

**The light probe ran over the whole house — 55 lamps across 9 integrations — and found nothing the
app gets wrong.** 20 lamps confirm `impliesOn` (a `dim` write turns an off lamp on), 8 pre-stage
successfully, and **no lamp in 55 gated a value behind `light_mode`** — consistent with the 1-in-36
rate that argued for writing the mode unconditionally. Every finding maps to an assumption already
documented and holding.

**It found three defects in the probe itself, all fixed here.**

- **A restore that could not put two Hue bulbs back.** `dim` was written first, and on a lamp found
  OFF the snapshot's `dim` is 0 — which a Hue treats as soft off, so every colour and temperature
  write after it was refused (`command (.color.xy) may not have effect`) and the run ended telling a
  person to set two lamps by hand. `dim` now goes last among the values. Replaying the same values in
  that order restored both bulbs exactly, which is the fix's own proof; `restorePlan()` is lifted out
  and unit-tested.
- **It woke a NAS it had already been told it could not switch off.** The device answered the
  probe's off write with `Device is always-on`, was switched ON for the echo step, and then refused
  both writes that would have put it back. A device that refuses to be switched off is now never
  switched on — guarded in `write()`, where a fourth step cannot forget it — and says so as
  `PROBE_ONE_WAY_POWER`.
- **Two reporting faults.** A one-lamp run against a device that refused every write published
  `PROBE_SUSPECT_CACHE` at critical — whose own text says to believe nothing else in the report —
  because its population counted lamps that had taken no write. And the headline count double-counted
  run-level findings, showing 4 over a breakdown of 3.

**T53 was rendered — all 13 screens, at each screen's own height.** The daylight card and the curve
screen were read and are correct. The other eleven still want an eye.

**Still needs a person.** T3, T9, T10, T11, T54 as ever, and this release's physical lines T102, T103,
T105, T106 — plus T107–T111, which are the recorder-backed ones and were not run: the recorder is
built out of a launch build, and what is installed on this Homey is a launch build.

### Last run — 9 September 2026, Homey Pro 2023, firmware 13.5.0, app 0.7.0

*The build reported `0.7.0`; that work is part of 0.6.0 now. The number is left as the build
actually reported it, because a run record that does not match the archive it produced is worse
than one that needs this footnote.*

`full --yes`: **69 OK, 1 failed, 1 skipped**, plus `restart --yes` (4 OK) and the recorder lines
T98–T101 by hand. The skip was T34 in a SEPARATE `restart` run, after `full`'s teardown had already
removed the devices it built; T34 itself passed inside `full`.

**Two defects found, both fixed in this release, and neither reachable from a unit test.**

- **`process.memoryUsage()` throws in the app sandbox** (§17). It was called bare inside the object
  literal handed to `record()`, and a literal is evaluated in full before the call — so one throwing
  property took the whole health sample with it and the `catch` wrote a `sampling_error` in its
  place, once per sample, for the life of the recording. The first archive this feature ever produced
  contained **eight identical errors and zero health samples**, and the analysis reported
  `maxRssBytes: 0` because there had never been a reading to take a maximum of. Guarded; the boot
  after the fix produced a health sample with `memory: null` and every other field intact. This is
  precisely the class of bug the week-long recorder exists to surface, and it surfaced its own.
- **`onUninit`'s asynchronous work does not complete** (§17), so `app_shutdown` never reaches the
  archive. `recording_stopped` — same `record()`, same `flush()`, same `fsync` — arrives reliably,
  because it runs inside a request the platform waits for; that is the discriminator. Moving the call
  from the last line of `onUninit` to the first changed nothing. T99 was rewritten around `app_boot`,
  which is written on the way UP where there is no grace window to run out of.

**T60 failed at 63 MB PSS (+25.1 MB) and is the documented churn, not a leak.** The same line read
51.1 MB in 0.5.x and 56.3 MB after two passes in 0.6.0. A reinstall and re-measure gave **38.5 MB with
the recorder running** against **36.6 MB on the fresh install with none** — so the recorder itself
costs **+1.9 MB**, inside T101's 3 MB budget, and the 25 MB is the high-water mark of many
pair/teardown cycles in one app lifetime. Read T59 on a freshly installed app, as the 0.5.1 note
already said.

**T99 passed on the case that matters.** A plain `npx homey app install` of the same build kept the
run's `id`, `startedAt` and `endsAt` — 604800000 ms to the millisecond — with the record count growing
across it and `dropped: 0`. So `/userdata` and `homey.settings` both survive a plain install, which no
unit test could establish and the whole feature assumes. Three boots and one reinstall produced one
`runId`, four `bootId`s and a strictly monotonic sequence 1–353.

**T100's key hygiene is clean, and its threat model changed.** Zero occurrences of either Personal API
Key at 8, 16 and 32 characters, zero 20-plus hex runs anywhere in 152 KB of decompressed evidence, and
**five `<redacted>` markers** — so the redactor fired on real data rather than merely being present.
Against the raw served file: none of nine device and zone names, nor the household name, appears; all
26 frames are exactly `{iv, tag, data}`; the ciphertext is 41% printable against ~36% for random.
But the file **is** served without authentication (§17), so the cipher is load-bearing.

**T104 is answered, and it settles the R1 question the plan asked to confirm.** The class rule excludes
**18 of 58** `onoff` devices on this Homey, and every exclusion is right: household
appliances, a NAS, plain sockets, and Lightkeeper's own four
`class=service` devices. The one that settles it is **a tablet — `class: other`, and it has
`dim`** — that "onoff is the whole rule" would have offered as a dimmable light, so a curve
pointed at that room would have been setting a tablet's screen brightness. The reversal is correct.

**Also observed, incidentally.** T21 shows `light_mode` written alongside `light_temperature`, which
is the per-device mode decision holding on real lamps. The analysis of the pass's own evidence reported
42 succeeded writes, 12 **cancelled** — the write cancellation working — 4 overrides and 0
malformed records. And `credential: valid=false` in the first health sample after a boot is correct
rather than alarming: `revalidateCredential()` is fire-and-forget at start, so the opening sample can
precede it, and the archive showing that is useful.

**Still needs a person.** T3, T9, T10, T11, T54 as ever, plus this release's own physical lines:
**T102** (cut a lamp at the wall and watch the tile stop saying all is well), **T103** (edit a Flow by
hand AND switch a lamp off — the verdict-composition case), **T105** (hold a button; the ramp must stop
on release), **T106** (kill the socket; a lamp toggle must still reach the app). T53 was rendered — all
13 screens — but the images still want an eye on them; the daylight screen was read and is correct,
including the feedback notice properly hidden on a decreasing response. T101's settings-page half
(**Discard archive**) was not exercised, only the CLI path.

### Last run — 4 September 2026, Homey Pro 2023, firmware 13.5.0-rc.4, app 0.6.0 + the simplification pass

`node scripts/verify-hardware.mjs full --yes`: **71 OK, 1 failed, 0 skipped**, then **23 OK, 0
failed** for a second `pair repair` after the failure was fixed, and **7 OK** for `teardown`. The
two devices the pass did not create were untouched throughout and running at the end.

**The one failure was in the harness, not the app.** T77 reported that a Room-sensing Light "was
created but the app never registered a runtime for it — it did not initialise". It had initialised
perfectly. The check searched `controllers`, `schedules` and `circadian` in the status response and
omitted `daylight`, which is its own key — so a Room-sensing Light could only ever fail it. Fixed in
`scripts/verify-hardware.mjs`; T77 passes and reads "built daylight … the app reports it ready".
Worth remembering as a shape: a green pass is only as honest as the list the check looks in.

**What this run established about the simplification work.** All five device types pair and all five
repair with the shared pairing-session module (B1/B2) and the spliced views (C2b). Every default
name came back as its own device type's — "Desk lamp schedule", "Floor lamp curve",
"Spot L | Office daylight" — which is the `naming` parameter, the id prefix and the store key all
arriving correctly from one place. And the two pre-existing devices survived the
`MigrationResult.value` → `.plan` rename, which was the single most consequential change in the
whole pass and the one no test could settle.

**Memory, and a number not to chase.** T59/T60 read **56.3 MB PSS** after two full passes in one app
lifetime — past the 50 MB ceiling. After `restart`: **34.8 MB**, which is the documented steady
state (over Homey's 30 MB guideline, inside the 50 we accepted). So running the pass twice
back-to-back inflates PSS by ~20 MB of high-water that a restart returns; that is churn, not a leak,
and T59 should be read after a restart rather than after a marathon.

**Platform §8 gained a measurement.** Probing the app's own HTTP surface established that the Homey
serves files beside a pair view — `pair/<viewId>.assets/probe.js` as `application/javascript`, a
bare `pair/probe.css` as `text/css` — while refusing `app.json`, `app.js` and `locales/en.json`. It
is a directory whitelist, not a static server. That contradicts the in-code comment that said a
shared stylesheet had "nowhere to put one", and it is why C2b's splice is a stepping stone rather
than the end state. Still unmeasured, and needing the Homey app rather than the API: whether an
injected view's own external reference loads once the pairing container has placed the view in its
shared document. §8 carries the one-minute test.

Still needing a person: T3, T9-T11, T53, T54, and the save half of the repair line (then T88, since
retired; `repairsave` now answers it by machine as T177).


### Last run — 2 September 2026, Homey Pro 2023, firmware 13.5.0-rc.4, app 0.5.1 + the code-review pass

`node scripts/verify-hardware.mjs full --yes`: **53 OK, 0 failed, 4 skipped.** Then `pair`, a
targeted T66 probe, and `teardown` — which left 0 Lightkeeper devices and 0 generated Flows, and
touched none of the household's own.

**T66 PASSED**, and it is the line this pass was added for. The script cannot reach it, so it was
driven directly: set the circadian light's `onoff` to false and then true, the way the tile does,
reading `GET /` and `GET /diagnostics` around each tap.

- both taps were accepted, neither threw
- the device reported `enabled=false state=disabled`, then `enabled=true state=ready`
- `/` and `/diagnostics` answered before, between and after, listing 2 curve devices each time
- `POST /curves/tick` afterwards returned `{"ticked":2}` — both curve runtimes alive and ticking

Before the fix every one of those would have failed: the tap threw inside `subscribeAll()`, the
runtime was left stopped but still registered, and `diagnostics()` then threw for every curve-driven
device, taking the settings page and the bug-report export down with it.

What else the run confirmed that this release changed:

- **T17** the schedule's pause switch: `paused=true, still available while paused=true, resumed=true`
  — the same `setEnabled` path as T66, on the device type whose plan shape always matched, so the
  `planForRuntime` hook did not break the case that worked.
- **T33** `"n2_on|press" → toggle`, accepted, 1 write reached the lights — the extracted
  `intakeBridgeEvent` running end to end on hardware.
- **T18** the Flow folder followed a device rename, which exercises the folder lock's re-read.
- **T32/T34** all four devices came back available after a restart, both curve runtimes `ready`.
- **T40** controller and schedule left `needs_credential` without a restart once the key came back.
- **T45** 6523 characters of diagnostics, no key material — on a payload that now carries
  `staleReplacements`.
- **T46** every driver's repair screens answered with that device's own values, circadian included.
- **T59/T60** 28.7 MB PSS on a fresh install with no devices; 45.1 MB after the pass (+10.2 MB), over
  the 30 MB guideline and inside the 50 MB accepted — consistent with platform §15's ~44 MB, so the
  review's deletions moved nothing.

**The 4 skips were closed the same day, and closing them found two bugs.** T21, T24, T27 and T29
reported `none of its lamp(s) is on, so there was nothing to write to` — and needing a person to
flick a switch was the first problem. `askForALampOn` prompted, and returned false with no TTY, so
an unattended run skipped rather than asked. `switchALampOn` now switches a target lamp on itself,
names it in the report and puts it back; with every office lamp OFF the same four lines run.

Then they failed, and the read-back was reading `homey-api`'s cache — `capabilityValue()` did not
pass `$cache: false`, so it returned the value from before the write. That is why the 30 August pass
recorded T21/T24 as a Hue Bridge echoing late and `hardware-test-coverage.md` recorded T25 as lamps
refusing external writes: both were a stale client-side read, and T25's fifteen-second poll made it
look conclusive. **The app had the same defect in `LightTargetAdapter.refresh()`**, which is a real
user-facing bug — see platform §15.

With both fixed: `pair preview rejoin teardown` with every lamp off gives **32 OK, 0 failed, 0
skipped**, and a full pass gives **0 skipped**. T25 passes for the first time in any recorded run —
"marked overridden and still holds 0.350" — which is the "a value set by hand is left alone"
property.

**T70 answered, with a caveat worth keeping.** 31.8 MB PSS on a fresh install once devices are
paired, against 28.7 MB with none — so the review's deletions moved nothing. The caveat is a change
made and then reverted on the strength of this number: opting `DeviceCatalog`'s two `getAll` sites
out of the cache cost 5.2 MB of floor, because nothing cached means every invalidation re-parses
every device and V8 never gives the pages back (§15). A mid-pass T59 of 60.3 MB was also seen, after
many pair/teardown cycles in one app lifetime; it fell to 46 MB across the pass, because the pass
restarts the app. Treat T59 as meaningful only on a freshly installed app.

Still needing a person, unchanged: **T3**, **T9**, **T10**, **T11**, **T53**, **T54** — and from this
release's own lines, **T67** (a repair that SAVES an edit; T46 only proves the screens are seeded,
not that a save round-trips), **T68** (needs a colour-only lamp) and **T69** (needs a zone deleted
mid-pairing).

### Last run — 30 August 2026, Homey Pro 2023, firmware 13.4.1, app 0.5.0

*The 0.5.0 lines T55&ndash;T58 were retired with this section when 0.5.1 rewrote it; what they found is recorded below and in `docs/hardware-test-coverage.md`. T59 and T60, the two memory readings, were kept rather than retired: `memory` reports them on every pass.*

`node scripts/verify-hardware.mjs full --yes`: **50 OK, 3 failed, 5 skipped.** All three failures
were investigated and none is a defect in the app.

- **T21 and T24 failed, and the writes had in fact landed.** Both said a `light_temperature` write
  to a Hue lamp "did not take" — written 1.000, lamp holding 0.850. Reading the same lamp back
  afterwards showed `light_temperature: 1` — exactly what the app wrote. The two **T25 SKIPPED**
  lines have the same shape: the hand-set 0.650 the script said was "never reported" was sitting on
  the lamp when it was read again. **A Hue Bridge lamp can echo a new value back to Homey later than
  this script waits for it**, so a read-back immediately after a write can report the previous
  value. The app is fine; the script's read-back window is the thing to widen. Until it is, treat a
  T21/T24/T25 failure as unproven rather than failed, and confirm by reading the lamp again.
- **T60 tripped the 50 MB ceiling at 51.1 MB**, addressed in that line above: it is the pass's own
  high-water mark, not retention. A reinstall and immediate re-measure gave 12.2 MB.

Still outstanding, and each needs a person: **T3**, **T9**, **T10**, **T11**, **T54**, and the nine
screens of **T53** that were not read. T9–T11 need a finger on a real remote — but a controller you
paired by hand now **survives** `full`, which deletes only the devices it built itself, so they no
longer mean re-pairing one first.

## 5. How to report

One line per number, in the order above:

```
T24 OK
T46 failed: Repair on the schedule showed unknown_error_getting_file
T157 OK — Hue spots took the amber, the kitchen strip went warm instead
```

For anything that failed, add:

1. What you did.
2. What happened instead.
3. **The diagnostics report**: Homey settings → Lightkeeper → **Show diagnostics** → **Copy for a bug report**. It contains no API key. It does contain your device and zone names.

For a schedule that did not fire, the two lines worth quoting from that report are `catchUpRefusals` and `lastRejection` — they say why.

---

Background — what the script covers, what the test suite covers instead, and why some old lines were retired — is in [`hardware-test-coverage.md`](hardware-test-coverage.md). You do not need it to run the pass.
