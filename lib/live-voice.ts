// The tutor's live voice: one full-duplex audio call (OpenAI GPT-Live over
// WebRTC) that listens while it speaks, so the student can interrupt, the
// tutor can say "mm-hm" while they explain, and small talk is answered at
// once without a round trip to the board tutor.
//
// The board tutor (/api/tutor) still decides what is taught and what is
// written. When the student asks for something the board is needed for, the
// voice delegates; CoInk asks the board tutor, and each phrase of its answer
// is handed back to the voice (session.commentary.append) as the pen writes
// it. A phrase is a Clip, the same seam the classic voice uses, so the
// turn's timing code (StudyCanvas playNext) runs unchanged: the ink starts
// with the voice's first words and keeps pace with them.
//
// Without GPT-Live access, the classic ear and voice (lib/voice.ts) are used.

import type { Clip } from "./voice.ts";
import { PhraseClock, Transcript, backchannel, needsBoard, thinkingSound, wantsSpace, wantsStop, type Line } from "./live-turns.ts";

export type LiveEvents = {
  // A student turn the board tutor should answer.
  onTurn: (text: string) => void;
  // Any finished line of student speech, with when it started and ended (performance.now()).
  onStudentLine: (text: string, start: number, end: number) => void;
  // The voice's own words (small talk, lead-ins), not a phrase CoInk handed it.
  onTutorLine: (text: string, start: number, end: number) => void;
  // True while the student is mid-sentence.
  onHearing: (hearing: boolean) => void;
  // The student talked over the tutor with more than a "mm-hm".
  onBargeIn: (text: string) => void;
  // "Stop", "wait", "let me try".
  onStop: (text: string) => void;
  // The call ended. `fallback` means live voice isn't working here: use the classic ear.
  onEnded: (reason: string | null, fallback: boolean) => void;
  // Connecting, listening, speaking...
  onState?: (state: "connecting" | "live" | "off") => void;
};

const now = () => performance.now();
const LINE_SETTLE_MS = 900; // quiet after which a line of speech is finished
const IDLE_END_MS = 6 * 60_000; // no one has said anything: hang up (the call is billed by the minute)

type Waiter = { clock: PhraseClock; onStart: (ms: number | null) => void; onEnd: () => void; startedFired: boolean };

export class LiveVoice {
  private pc: RTCPeerConnection | null = null;
  private channel: RTCDataChannel | null = null;
  private mic: MediaStream | null = null;
  private audio: HTMLAudioElement | null = null;
  private wanted = false;
  private ready = false;
  private muted = false;
  private transcript = new Transcript();
  private settleTimer: Record<"student" | "tutor", ReturnType<typeof setTimeout> | null> = { student: null, tutor: null };
  private delegation: string | null = null; // the board turn the phrases belong to
  private pendingDelegation: ReturnType<typeof setTimeout> | null = null;
  private fallbackTurn: ReturnType<typeof setTimeout> | null = null;
  private seen = new Set<string>();
  private waiters = new Set<Waiter>();
  private ticker: ReturnType<typeof setInterval> | null = null;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private quiet = false; // told to stop; stays quiet until the student speaks again
  private boardBusy: () => boolean = () => false;

  constructor(private events: LiveEvents) {}

  get active() {
    return this.wanted;
  }

  // Whether a board turn is in progress (so a plain line isn't sent twice).
  watchBoard(busy: () => boolean) {
    this.boardBusy = busy;
  }

  start() {
    if (this.wanted) return;
    this.wanted = true;
    void this.connect();
  }

  stop() {
    this.end(null, false);
  }

  // Full duplex: the microphone stays open while the tutor talks (echo
  // cancellation keeps it from hearing itself), so these do nothing.
  pause() {}
  resume() {}

  setMuted(muted: boolean) {
    this.muted = muted;
    if (this.audio) this.audio.muted = muted;
  }

  // The phrases that follow answer the board turn the voice delegated
  // (null: a glance at the page that nobody asked for).
  setDelegation(id: string | null) {
    this.delegation = id;
  }

  // A phrase of a board turn, said by the live voice when played.
  clip(text: string): Clip {
    let waiter: Waiter | null = null;
    return {
      play: (onStart, onEnd) => {
        if (!this.ready) {
          onStart(null);
          setTimeout(onEnd, 0);
          return;
        }
        if (this.quiet) {
          this.quiet = false;
          if (this.audio) this.audio.muted = this.muted;
        }
        this.send({ type: "session.commentary.append", event_id: id(), delegation_id: this.delegation, content: text.slice(0, 1200) });
        waiter = { clock: new PhraseClock(text, now(), this.muted ? 150 : 900), onStart, onEnd, startedFired: false };
        this.waiters.add(waiter);
        this.tick();
      },
      stop: () => {
        if (waiter) this.waiters.delete(waiter);
        waiter = null;
      },
    };
  }

  // Background the voice may use later, never said as it is.
  note(text: string) {
    this.send({ type: "session.thinking.append", event_id: id(), delegation_id: null, content: text.slice(0, 1200) });
  }

  // Stop talking now (a new page, the stop square) and stay quiet until spoken to.
  hush() {
    this.waiters.clear();
    this.quiet = true;
    if (this.audio) this.audio.muted = true;
    this.send({
      type: "session.instructions.append",
      event_id: id(),
      delegation_id: null,
      content: "Stop what you were saying now. Stay silent until the student speaks to you again.",
    });
  }

  // ---------- the call ----------
  private async connect() {
    this.events.onState?.("connecting");
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof RTCPeerConnection === "undefined") throw new Fallback("This browser can't hold a live call.");
      const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
      if (!this.wanted) return mic.getTracks().forEach((t) => t.stop());
      this.mic = mic;
      const pc = (this.pc = new RTCPeerConnection());
      const track = mic.getAudioTracks()[0];
      track.onended = () => this.end("The microphone was disconnected.", false);
      pc.addTrack(track, mic);
      const audio = (this.audio = new Audio());
      audio.autoplay = true;
      audio.muted = this.muted;
      pc.ontrack = (e) => {
        audio.srcObject = e.streams[0] ?? new MediaStream([e.track]);
        void audio.play().catch(() => {});
      };
      const channel = (this.channel = pc.createDataChannel("oai-events"));
      channel.onmessage = (e) => {
        try {
          this.receive(JSON.parse(e.data));
        } catch {
          // an event we can't read: ignore it
        }
      };
      channel.onclose = () => this.wanted && this.end("The live call dropped.", !this.ready);
      pc.onconnectionstatechange = () => {
        if (pc.connectionState === "failed") this.end("The live call dropped.", !this.ready);
      };
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      await iceGathered(pc);
      const res = await fetch("/api/live", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sdp: pc.localDescription?.sdp ?? offer.sdp }),
      });
      const data = (await res.json().catch(() => ({}))) as { sdp?: string; error?: string };
      if (!res.ok || !data.sdp) throw new Fallback(data.error ?? `Live voice is unavailable (${res.status}).`);
      if (!this.wanted) return;
      await pc.setRemoteDescription({ type: "answer", sdp: data.sdp });
      // no session within a while: give up and use the classic voice
      setTimeout(() => !this.ready && this.wanted && this.end("Live voice didn't start.", true), 15_000);
    } catch (e) {
      if (!this.wanted) return;
      const blocked = e instanceof DOMException && e.name === "NotAllowedError";
      this.end(blocked ? "The microphone is blocked. Allow it in the address bar to talk to me." : e instanceof Error ? e.message : "Live voice is unavailable.", !blocked);
    }
  }

  private send(packet: Record<string, unknown>) {
    if (this.channel?.readyState !== "open") return;
    try {
      this.channel.send(JSON.stringify(packet));
    } catch {
      // the channel closed under us; onclose ends the call
    }
  }

  private receive(e: { type: string; delta?: string; start_ms?: number; end_ms?: number; delegation?: { id: string; target: string }; reason?: string }) {
    if (e.type === "session.started") {
      this.ready = true;
      this.events.onState?.("live");
      this.ticker = setInterval(() => this.tick(), 80);
      this.stillHere();
      return;
    }
    if (e.type === "session.closed") {
      if (this.wanted) this.end(e.reason === "close_requested" ? null : "The live call ended.", !this.ready);
      return;
    }
    if (e.type === "session.delegation.created" && e.delegation?.target === "client") {
      const did = e.delegation.id;
      if (this.seen.has(did)) return;
      this.seen.add(did);
      // the last words of the request can arrive just after the delegation
      if (this.pendingDelegation) clearTimeout(this.pendingDelegation);
      const line = this.transcript.last("student");
      this.pendingDelegation = setTimeout(() => this.delegate(did), line && !line.final ? 250 : 120);
      return;
    }
    if (e.type === "session.input_transcript.delta" && e.delta) return this.heard(e.delta);
    if (e.type === "session.output_transcript.delta" && e.delta) return this.said(e.delta);
  }

  // Student speech, fragment by fragment.
  private heard(delta: string) {
    this.stillHere();
    const t = now();
    const { line } = this.transcript.add("student", delta, t, t);
    const text = line.text.trim();
    if (!text) return;
    this.events.onHearing(true);
    if (this.fallbackTurn) clearTimeout(this.fallbackTurn);
    this.restartSettle("student");
    if (wantsStop(text) || (wantsSpace(text) && text.split(/\s+/).length <= 8)) {
      if (!line.handled) {
        line.handled = true;
        this.events.onStop(text);
      }
      return;
    }
    if (this.quiet && !backchannel(text)) {
      this.quiet = false;
      if (this.audio) this.audio.muted = this.muted;
    }
    // talking over the tutor with more than a "mm-hm" (or a hesitation)
    if (this.waiters.size && !backchannel(text) && text.split(/\s+/).length >= 2) this.events.onBargeIn(text);
  }

  // The voice's own words, fragment by fragment.
  private said(delta: string) {
    this.stillHere();
    const t = now();
    const { line } = this.transcript.add("tutor", delta, t, t);
    this.restartSettle("tutor");
    for (const w of this.waiters) if (w.clock.words(t, line.text) === "started") this.fire(w, "started");
  }

  private restartSettle(who: "student" | "tutor") {
    const timer = this.settleTimer[who];
    if (timer) clearTimeout(timer);
    this.settleTimer[who] = setTimeout(() => this.settle(who), LINE_SETTLE_MS);
  }

  // A line of speech is over.
  private settle(who: "student" | "tutor") {
    const line = this.transcript.finish(who);
    if (who === "student") this.events.onHearing(false);
    if (!line) return;
    const text = line.text.trim();
    if (who === "tutor") {
      if (!thinkingSound(text)) this.events.onTutorLine(text, line.start, line.end);
      return;
    }
    this.events.onStudentLine(text, line.start, line.end);
    // A real request the voice didn't hand over: give it to the board tutor
    // anyway, unless a board turn is already answering it.
    if (!line.handled && needsBoard(text)) {
      this.fallbackTurn = setTimeout(() => {
        if (line.handled || this.boardBusy()) return;
        line.handled = true;
        this.delegation = null;
        this.events.onTurn(text);
      }, 1400);
    }
  }

  private delegate(did: string) {
    this.pendingDelegation = null;
    const line: Line | undefined = this.transcript.last("student");
    const text = line?.text.trim() ?? "";
    if (!line || !text) {
      // nothing heard to hand over: tell the voice so it doesn't wait for a result
      this.send({ type: "session.thinking.append", event_id: id(), delegation_id: did, content: "Nothing to show on the page for this. Carry on the conversation yourself." });
      return;
    }
    line.handled = true;
    if (this.fallbackTurn) clearTimeout(this.fallbackTurn);
    this.delegation = did;
    this.events.onTurn(text);
  }

  private tick() {
    const t = now();
    for (const w of [...this.waiters]) {
      const change = w.clock.tick(t);
      if (change) this.fire(w, change);
    }
  }

  private fire(w: Waiter, change: "started" | "ended") {
    if (change === "started" && !w.startedFired) {
      w.startedFired = true;
      w.onStart(w.clock.estimate);
    } else if (change === "ended") {
      this.waiters.delete(w);
      if (!w.startedFired) {
        w.startedFired = true;
        w.onStart(w.clock.estimate);
      }
      w.onEnd();
    }
  }

  private stillHere() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.end(null, false), IDLE_END_MS);
  }

  private end(reason: string | null, fallback: boolean) {
    if (!this.wanted) return;
    this.wanted = false;
    this.ready = false;
    for (const t of [this.pendingDelegation, this.fallbackTurn, this.idle, this.settleTimer.student, this.settleTimer.tutor]) if (t) clearTimeout(t);
    if (this.ticker) clearInterval(this.ticker);
    this.ticker = null;
    // let any phrase in progress finish by its estimate rather than hang
    for (const w of [...this.waiters]) this.fire(w, "ended");
    this.waiters.clear();
    this.channel?.close();
    this.pc?.close();
    this.mic?.getTracks().forEach((t) => t.stop());
    if (this.audio) this.audio.srcObject = null;
    this.channel = this.pc = this.mic = this.audio = null;
    this.transcript = new Transcript();
    this.events.onHearing(false);
    this.events.onState?.("off");
    this.events.onEnded(reason, fallback);
  }
}

class Fallback extends Error {}

const id = () => `coink_${Math.random().toString(36).slice(2, 12)}`;

function iceGathered(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", check);
      resolve();
    };
    const check = () => pc.iceGatheringState === "complete" && done();
    const timer = setTimeout(done, 2000);
    pc.addEventListener("icegatheringstatechange", check);
  });
}

// Whether this server offers live voice (OPENAI_API_KEY set, COINK_LIVE not off).
export async function liveAvailable(): Promise<boolean> {
  try {
    const res = await fetch("/api/live");
    return res.ok && ((await res.json()) as { available?: boolean }).available === true;
  } catch {
    return false;
  }
}
