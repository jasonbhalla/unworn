import { describe, expect, it } from 'vitest';
import {
  mixedRealityHeadset,
  seeThroughGlasses,
  virtualRealityHeadset,
} from '../display/profile.js';
import { NS_PER_MS, NS_PER_S } from '../sim/clock.js';
import { createLivingRoom } from '../sim/room.js';
import { Headset, type AppFrame, type StageSwitches } from './headset.js';

const world = createLivingRoom();

/** Shake the head at about 190 degrees a second and report the last second. */
function shake(
  setup: { switches?: Partial<StageSwitches>; appRenderMs?: number } = {},
  profile = mixedRealityHeadset,
) {
  const headset = new Headset({ profile, world });
  Object.assign(headset.switches, setup.switches);
  if (setup.appRenderMs !== undefined) headset.appRenderMs = setup.appRenderMs;
  headset.wearer.enqueue({ type: 'shake', axis: 'yaw', amplitude: 0.35, hz: 1.5, cycles: 6 });
  headset.advance(1700 * NS_PER_MS);
  return { registration: headset.registration, timing: headset.timing, headset };
}

describe('display pipeline', () => {
  it('keeps virtual content in place during a fast head shake', () => {
    const { registration, timing } = shake({}, virtualRealityHeadset);
    expect(registration.meanArcmin).toBeLessThan(1);
    expect(registration.peakArcmin).toBeLessThan(2);
    expect(timing.appFps).toBeGreaterThanOrEqual(89);
    expect(timing.repeatedFraction).toBe(0);
  });

  it('with cameras, is left with the parallax of the cameras’ own travel', () => {
    // The head turns about the neck, so a shake carries the cameras sideways at up to
    // 0.27 m/s, and the video is a few hundredths of a second old when it is shown.
    // Reprojection by rotation alone cannot undo that: for a point 2 m away, a few
    // arcminutes are left, and the virtual object is off by the same amount against it.
    const { registration, timing } = shake();
    expect(registration.worldLagArcmin).toBeGreaterThan(3);
    expect(registration.worldLagArcmin).toBeLessThan(7);
    expect(registration.meanArcmin).toBeGreaterThan(3);
    expect(registration.meanArcmin).toBeLessThan(7);
    expect(registration.peakArcmin).toBeLessThan(12);
    expect(timing.appFps).toBeGreaterThanOrEqual(89);
    expect(timing.repeatedFraction).toBe(0);
  });

  it('is at rest when the head is at rest', () => {
    const headset = new Headset({
      profile: mixedRealityHeadset,
      world,
      wearer: { restlessness: 0 },
    });
    headset.advance(NS_PER_S);
    expect(headset.registration.peakArcmin).toBeLessThan(1e-6);
    // A head held as still as a person can hold it still moves a little.
    const person = new Headset({ profile: mixedRealityHeadset, world });
    person.advance(NS_PER_S);
    expect(person.registration.peakArcmin).toBeGreaterThan(1e-6);
    expect(person.registration.peakArcmin).toBeLessThan(0.8);
  });

  it('shows the room late without passthrough reprojection', () => {
    const { registration } = shake({ switches: { videoReprojection: false } });
    // About 24 ms of camera latency at up to 190 degrees a second.
    expect(registration.worldLagArcmin).toBeGreaterThan(60);
    expect(registration.meanArcmin).toBeGreaterThan(60);
  });

  it('shows the room late without prediction', () => {
    const on = shake().registration.worldLagArcmin;
    const off = shake({ switches: { prediction: false } }).registration.worldLagArcmin;
    expect(off).toBeGreaterThan(5 * on);
  });

  it('hides a slow app with reprojection, and shows it without', () => {
    const slow = shake({ appRenderMs: 30 });
    expect(slow.timing.appFps).toBeLessThan(35);
    expect(slow.timing.repeatedFraction).toBeGreaterThan(0.6);
    expect(slow.registration.meanArcmin).toBeLessThan(5);
    const bare = shake({ appRenderMs: 30, switches: { reprojection: false } });
    expect(bare.registration.meanArcmin).toBeGreaterThan(30);
  });

  it('puts the room in the wrong place without lens correction', () => {
    const { registration } = shake({ switches: { lensCorrection: false } });
    // The error grows away from the middle of the view; the measured point is near it.
    expect(registration.worldLagArcmin).toBeGreaterThan(20);
  });

  it('measures the delays it was configured with', () => {
    const { timing } = shake();
    const p = mixedRealityHeadset;
    const refreshMs = 1000 / p.display.refreshHz;
    const photon = p.display.scanoutLatencyMs + p.display.persistenceMs / 2;
    // The compositor's pose is sampled `leadMs` before the refresh.
    expect(timing.finalPoseAgeMs).toBeCloseTo(p.compositor.leadMs + photon, 3);
    // An app that renders in 5 ms is shown at the next refresh.
    expect(timing.appFrameAgeMs).toBeCloseTo(refreshMs + photon, 1);
    // Video: camera latency, then the wait for the next compositor run, then to the eye.
    expect(timing.videoAgeMs).toBeGreaterThan(p.passthrough.latencyMs + photon);
    expect(timing.videoAgeMs).toBeLessThan(
      p.passthrough.latencyMs + refreshMs + p.compositor.leadMs + photon + 0.01,
    );
  });

  it('smears less with a short flash than with a lit panel', () => {
    const flash = shake().headset.frontPanel!;
    const lit = shake({ switches: { lowPersistence: false } }).headset.frontPanel!;
    expect(flash.litEndNs - flash.litStartNs).toBe(
      mixedRealityHeadset.display.persistenceMs * NS_PER_MS,
    );
    expect(lit.litEndNs - lit.litStartNs).toBeGreaterThan(11 * NS_PER_MS);
  });

  it('runs every device profile, and is reproducible', () => {
    for (const profile of [mixedRealityHeadset, virtualRealityHeadset, seeThroughGlasses]) {
      const a = shake({}, profile),
        b = shake({}, profile);
      expect(a.registration).toEqual(b.registration);
      expect(a.registration.meanArcmin).toBeLessThan(profile.seeThrough === 'passthrough' ? 7 : 2);
      expect(Boolean(a.headset.frontPanel!.video)).toBe(profile.seeThrough === 'passthrough');
    }
  });

  it('with see-through optics, shows content late against the real world unless it predicts', () => {
    // Glasses cannot delay reality: any error in the predicted pose is seen directly.
    const on = shake({}, seeThroughGlasses).registration.meanArcmin;
    const off = shake({ switches: { prediction: false } }, seeThroughGlasses).registration
      .meanArcmin;
    expect(off).toBeGreaterThan(5 * on);
    expect(shake({}, seeThroughGlasses).registration.worldLagArcmin).toBe(0);
  });

  /** Run a second with a real application attached; report its frames and when each was lit. */
  function withApp(tookMs?: number) {
    const headset = new Headset({ profile: mixedRealityHeadset, world });
    const frames: AppFrame[] = [];
    const shown: { frame: AppFrame; litStartNs: number; litEndNs: number }[] = [];
    headset.app = {
      drawFrame(frame) {
        // Called at the instant the frame begins, with the pose to draw for.
        expect(frame.beginNs).toBe(headset.nowNs);
        expect(frame.external).toBe(true);
        frames.push(frame);
        const panel = headset.frontPanel;
        if (panel?.app && shown.at(-1)?.frame !== panel.app) {
          shown.push({ frame: panel.app, litStartNs: panel.litStartNs, litEndNs: panel.litEndNs });
        }
        return tookMs;
      },
    };
    headset.advance(NS_PER_S);
    return { headset, frames, shown };
  }

  it('wakes a real application once a frame, for the moment its frame is shown', () => {
    const { frames, shown } = withApp();
    const refreshNs = NS_PER_S / mixedRealityHeadset.display.refreshHz;
    expect(frames.length).toBeGreaterThanOrEqual(89);
    // Woken on the display's refreshes, one frame at a time.
    for (let i = 1; i < frames.length; i++) {
      expect(frames[i].id).toBe(frames[i - 1].id + 1);
      const gap = (frames[i].beginNs - frames[i - 1].beginNs) / refreshNs;
      expect(Math.abs(gap - Math.round(gap))).toBeLessThan(1e-3);
    }
    // The time the app was told its frame would be seen is when the panel was lit with it.
    expect(shown.length).toBeGreaterThan(80);
    for (const { frame, litStartNs, litEndNs } of shown) {
      expect(frame.displayNs).toBeGreaterThanOrEqual(litStartNs);
      expect(frame.displayNs).toBeLessThanOrEqual(litEndNs);
    }
  });

  it('takes a real application’s own word for how long it drew', () => {
    const { headset, shown } = withApp(25);
    // 25 ms is more than two refreshes at 90 Hz: a new frame every third refresh.
    expect(headset.timing.appFps).toBe(30);
    expect(headset.latestApp!.readyNs - headset.latestApp!.beginNs).toBe(25 * NS_PER_MS);
    // After its first frame the headset knows how slow the app is, and aims each
    // frame at the refresh that will first show it.
    expect(shown.length).toBeGreaterThan(25);
    for (const { frame, litStartNs, litEndNs } of shown.slice(2)) {
      expect(frame.displayNs).toBeGreaterThanOrEqual(litStartNs);
      expect(frame.displayNs).toBeLessThanOrEqual(litEndNs);
    }
    headset.app = null;
    headset.advance(2 * NS_PER_S);
    expect(headset.timing.appFps).toBeGreaterThanOrEqual(89);
    expect(headset.latestApp!.external).toBe(false);
  });
});
