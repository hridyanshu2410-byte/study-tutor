import { test } from "node:test";
import assert from "node:assert/strict";
import { PhraseClock, Transcript, backchannel, liveInstructions, needsBoard, socialSpeech, speechMs, thinkingSound, wantsSpace, wantsStop } from "./live-turns.ts";

test("hesitations and mm-hms keep the speaker going; real words don't", () => {
  for (const t of ["um", "Hmm.", "mm", "uhh, hmm"]) assert.ok(thinkingSound(t), t);
  for (const t of ["mm-hmm", "yeah", "Okay.", "I see", "got it"]) assert.ok(backchannel(t), t);
  for (const t of ["yeah but why is it 2x", "okay so I divide by two", "I see the mistake now"]) assert.ok(!backchannel(t), t);
});

test("stop, wait and let me try are heard as stop", () => {
  for (const t of ["stop", "Wait.", "hold on", "okay, stop there", "hang on a second", "wait a sec", "let me think", "shh"]) assert.ok(wantsStop(t), t);
  for (const t of ["wait, why is that negative?", "don't stop explaining", "can you stop by the next step and show me"]) assert.ok(!wantsStop(t), t);
  assert.ok(wantsSpace("let me try it on my own"));
  assert.ok(!wantsSpace("try the next one"));
});

test("only real requests go to the board tutor", () => {
  for (const t of ["hello", "thanks", "mm-hmm", "stop", "are you there?"]) assert.ok(!needsBoard(t), t);
  assert.ok(socialSpeech("hi, can you hear me"));
  for (const t of ["why is this negative?", "what do I do next", "is 2x = 8 right", "I think it's the chain rule"]) assert.ok(needsBoard(t), t);
});

test("fragments become lines, a long gap starts a new one", () => {
  const tr = new Transcript(1000);
  assert.equal(tr.add("student", "what ", 0, 0).fresh, true);
  assert.equal(tr.add("student", "is this", 300, 300).fresh, false);
  tr.add("tutor", "Mm-hm.", 400, 400);
  assert.equal(tr.last("student")?.text, "what is this");
  assert.equal(tr.add("student", "and that", 2000, 2000).fresh, true);
  assert.equal(tr.lines.filter((l) => l.who === "student").length, 2);
  const done = tr.finish("student");
  assert.equal(done?.text, "and that");
  assert.equal(tr.finish("student"), null, "a finished line isn't finished twice");
});

test("a phrase starts with the voice's first real words, not its 'hmm'", () => {
  const c = new PhraseClock("So what happens to both sides when you divide", 0);
  assert.equal(c.words(200, "Hmm"), null);
  assert.equal(c.tick(300), null);
  assert.equal(c.words(400, "Hmm, so what"), "started");
  assert.equal(c.started, 400);
});

test("a phrase with no caption starts anyway, and ends once the voice goes quiet", () => {
  const c = new PhraseClock("Look at the left side first.", 0, 900, 650);
  assert.equal(c.tick(500), null);
  assert.equal(c.tick(950), "started");
  // still talking
  c.words(1500, "Look at the left side");
  assert.equal(c.tick(1700), null);
  // quiet for long enough after half the estimate
  assert.equal(c.tick(1500 + 700), "ended");
  assert.equal(c.tick(5000), null, "ends once");
});

test("a phrase never hangs: it ends well past its estimate even if the voice keeps going", () => {
  const text = "One two three four five six seven eight nine ten";
  const c = new PhraseClock(text, 0);
  c.words(100, "One");
  let ended = false;
  for (let t = 200; t < 20_000 && !ended; t += 100) {
    c.words(t, "and more");
    ended = c.tick(t) === "ended";
    if (ended) assert.ok(t >= speechMs(text) * 1.8 + 1000 && t < speechMs(text) * 1.8 + 1300);
  }
  assert.ok(ended);
});

test("the voice is told to delegate teaching and never give answers", () => {
  const s = liveInstructions();
  assert.match(s, /Delegation/);
  assert.match(s, /Never give the answer/);
  assert.match(liveInstructions({ onRequest: true }), /Speak only when they ask/);
});
