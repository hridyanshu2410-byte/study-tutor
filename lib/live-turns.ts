// The live voice's sense of a conversation: which words are only "mm-hm",
// which mean "stop", which ask for room to think, and when a line of speech
// has finished. Pure functions and small state, so they can be tested
// without a microphone. Used by lib/live-voice.ts.
//
// Several of the patterns come from Hridyanshu's Pip prototype (the
// STUDYAITOOL folder), adapted to CoInk.

// A hesitation on its own: "um", "hmm", "mm".
export function thinkingSound(text: string): boolean {
  const sounds = text
    .trim()
    .split(/[\s,.!?…—-]+/)
    .filter(Boolean);
  return sounds.length > 0 && sounds.every((s) => /^(?:u+(?:h+|m+)|h+m+|m+(?:hm+)?)$/i.test(s));
}

// "Mm-hm", "yeah", "okay", "I see": the listener keeping the speaker going.
// It says "I'm with you", never "you're right" and never "your turn".
export function backchannel(text: string): boolean {
  return (
    thinkingSound(text) ||
    /^(?:uh[- ]?huh|mm[- ]?hmm?|mhm|aha|ah|oh|yeah|yep|yes|right|ok(?:ay)?|got it|i see|sure|cool|nice|thanks?|thank you)[.!, ]*$/i.test(text.trim())
  );
}

// "Stop", "wait", "hold on", "let me think": the tutor goes quiet at once.
const STOP =
  /^(?:(?:okay|ok|yeah|yes|um+|uh+|h+m+|mm[- ]?hmm|no)[,.\s!…—]+)*(?:(?:hey )?coink[ ,]*)?(?:please )?(?:stop(?: there| talking)?|pause|(?:hang on|hold on|just wait|wait)(?: a (?:sec|second|minute|moment))?|be quiet|shh+|one sec(?:ond)?|let me (?:speak|think|try|finish))(?:[,.!? ]+(?:please))?[.?!, ]*$/i;
export const wantsStop = (text: string): boolean => STOP.test(text.trim());

// The student asks to work alone for a while.
export const wantsSpace = (text: string): boolean =>
  /\b(?:let me (?:think|try|work|do (?:it|this)|figure)|give me (?:a (?:minute|moment|second)|time|some time|space)|i(?:'|’)ll try|on my own|by myself|stay quiet|don.t (?:interrupt|tell me)|more time|no hints?)\b/i.test(text);

// Hello, thanks, are you there: the voice answers these itself.
export function socialSpeech(text: string): boolean {
  return /^(?:(?:hey|hi|hello|okay|ok|so)[ ,.!]+)*(?:hi|hello|hey|can you hear me|are you there|what(?: is|['’]s) your name|who are you|how are you(?: doing)?|good (?:morning|afternoon|evening|night)|goodbye|bye|see you|thanks(?: a lot)?|thank you(?: so much)?)[,.?! ]*$/i.test(text.trim());
}

// Says enough that the tutor at the board should answer it, rather than
// only the voice: not a hesitation, a "mm-hm", a greeting or a stop.
export function needsBoard(text: string): boolean {
  const t = text.trim();
  if (!t || backchannel(t) || socialSpeech(t) || wantsStop(t)) return false;
  return t.split(/\s+/).length >= 3 || /\?|\d/.test(t);
}

// How long a phrase takes to say, unhurried: about 2.6 words a second, with a floor.
export function speechMs(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(900, Math.round((words / 2.6) * 1000));
}

export type Speaker = "student" | "tutor";
export type Line = { who: Speaker; text: string; start: number; end: number; final: boolean; handled: boolean };

// Lines of speech built from streamed transcript fragments. A fragment more
// than `gap` ms after the last one starts a new line; a line is finished
// once nothing has arrived for `settle` ms (the caller runs that timer).
export class Transcript {
  lines: Line[] = [];
  private gap: number;
  constructor(gap = 1000) {
    this.gap = gap;
  }

  add(who: Speaker, delta: string, start: number, end: number): { line: Line; fresh: boolean } {
    let line = this.last(who);
    let fresh = false;
    if (!line || line.final || start - line.end > this.gap) {
      if (line && !line.final) line.final = true;
      line = { who, text: "", start, end, final: false, handled: false };
      this.lines.push(line);
      if (this.lines.length > 60) this.lines.shift();
      fresh = true;
    }
    line.text += delta;
    line.end = Math.max(line.end, end);
    return { line, fresh };
  }

  last(who: Speaker): Line | undefined {
    for (let i = this.lines.length - 1; i >= 0; i--) if (this.lines[i].who === who) return this.lines[i];
    return undefined;
  }

  // Ends the speaker's current line; returns it if it had words and was still open.
  finish(who: Speaker): Line | null {
    const line = this.last(who);
    if (!line || line.final) return null;
    line.final = true;
    return line.text.trim() ? line : null;
  }
}

// When a phrase handed to the voice is being heard, and when it is done.
// The voice paraphrases the phrase, so its length is only known roughly:
// it starts with the first spoken words after the phrase is sent (or after
// `startBy` ms, if no caption comes), and ends once the voice has gone quiet
// for `quietMs` after saying at least half the estimate, or at the latest
// well past the estimate.
export class PhraseClock {
  started: number | null = null;
  lastWords: number | null = null;
  ended = false;
  readonly estimate: number;
  readonly sentAt: number;
  private startBy: number;
  private quietMs: number;

  constructor(text: string, sentAt: number, startBy = 900, quietMs = 650) {
    this.estimate = speechMs(text);
    this.sentAt = sentAt;
    this.startBy = startBy;
    this.quietMs = quietMs;
  }

  // The voice said something. Hesitations don't start the phrase.
  words(at: number, text: string): "started" | null {
    if (this.ended) return null;
    this.lastWords = at;
    if (this.started == null && !thinkingSound(text)) {
      this.started = at;
      return "started";
    }
    return null;
  }

  // Checks the clock; returns what changed.
  tick(now: number): "started" | "ended" | null {
    if (this.ended) return null;
    if (this.started == null) {
      if (now - this.sentAt >= this.startBy) {
        this.started = now;
        return "started";
      }
      return null;
    }
    const elapsed = now - this.started;
    const quiet = this.lastWords == null ? elapsed : now - this.lastWords;
    if ((elapsed >= this.estimate * 0.5 && quiet >= this.quietMs) || elapsed >= this.estimate * 1.8 + 1000) {
      this.ended = true;
      return "ended";
    }
    return null;
  }
}

// What the live voice is told about itself. The board tutor (/api/tutor)
// still decides what is taught and what is written; the voice is how it sounds
// and when it speaks.
export function liveInstructions(opts: { onRequest?: boolean } = {}): string {
  const interrupt = opts.onRequest
    ? "Let the student work. Speak only when they ask you something, answer your question or ask for help. Don't react to self-talk."
    : "Let the student finish their sentence and their line. Leave thinking pauses alone; silence is not a request for the next step.";
  return `You're the voice of CoInk, a private tutor sitting beside one student at a shared page. You can hear them and talk with them. A teaching backend sees the page and writes and draws on it in your hand while you speak.

Voice: warm, close and relaxed, like talking across a desk. Short sentences, contractions, varied pitch, a little space before the key idea. Slow down for the tricky word and soften the end of a question. Now and then a quiet "hmm" or "so" as you think, never on consecutive turns and never inside math or names. No canned praise ("Great job!"), no stage directions, no narrating your process. Say math the way people say it aloud.

Listening: if the student is explaining at length, a soft "mm-hm" at a natural gap lets them keep the floor; it means "I'm listening", not "correct". If they add an answer, a correction or a question, respond to that at once. Skip any part of your question they already answered. Yield immediately to a real interruption or "stop". Brief overlap is natural.

When to speak: ${interrupt}

Delegation: hand to the backend EVERY request about the subject or the page: questions about the topic, "is this right?", "what next?", "I'm stuck", "explain", "show me", any math, anything about what they wrote, drew, read or pointed at, and any reply to a question the backend asked. Delegate as soon as you know what they want, and delegate again if they change their mind. Answer greetings, "can you hear me", thanks and small talk yourself, briefly. Never guess what is on the page and never say whether work is right before the backend has looked.

While the backend works, at most one short, natural lead-in ("Okay, let's see." "Hmm, good question.") that commits to nothing; often say nothing. Never mention a backend, checking, waiting, tools or other people. When backend text arrives, it is what you say next, in your own rhythm: keep its meaning, its exact terms, math and facts, and its single question; skip anything you already said. The writing on the page follows your words, so say each part when you get it and don't run ahead.

Teaching: you are a Socratic tutor. Never give the answer or the next step yourself; the backend decides what to reveal and when. Never move on without a real attempt or a direct request. End on the question and genuinely wait.`;
}
