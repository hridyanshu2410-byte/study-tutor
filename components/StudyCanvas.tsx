"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getStroke } from "perfect-freehand";
import {
  distanceToStroke,
  groupLines,
  screenToWorld,
  strokeBox,
  strokesInLasso,
  unionBox,
  zoomAt,
  type Camera,
  type InkLine,
  type Point,
  type Stroke,
} from "@/lib/ink";
import type { Beat, PublicTurn, TurnEnd, TutorRequest } from "@/lib/tutor";
import { retime, speechMs, strokeAt, TurnPlanner, type Mark, type PenPlan } from "@/lib/handwriting";
import type { Box } from "@/lib/ink";
import { Conversation, keepClips, keptClip, liveVoiceOn, prepareClip, setLiveVoice, speechInputSupported, stopSpeaking, type Clip } from "@/lib/voice";
import { LiveVoice, liveAvailable } from "@/lib/live-voice";
import { ALL_LINES, thinkingAloud } from "@/lib/thinking-aloud";
import { useStudyMemory } from "@/lib/memory-store";
import type { AnkiNote } from "@/lib/anki";
import {
  dueCards,
  gradeCard,
  newCard,
  OUTCOME_RATING,
  RATING_LABEL,
  recordEvidence,
  shouldAddMistakeCard,
  weakSpots,
  whenText,
  type ReviewCard,
} from "@/lib/review";
import type { Grade } from "ts-fsrs";
import ReviewPanel from "./ReviewPanel";
import AccountMenu from "./AccountMenu";
import { flushCloud, loadCloud, logEvent, saveCloud, type Account } from "@/lib/cloud";
import { picturesFrom, type PageImage } from "@/lib/photo";
import { drawSim, playButton, runSeconds, SIM_H, SIM_W, simResult, type PageSim } from "@/lib/sims";
import { findSentence, isLiterature, paperDigest, phraseBoxes, type DocKind, type Paper } from "@/lib/paper";
import { openPaper } from "@/lib/paper-pdf";
import { typesetText } from "@/lib/text-doc";
import { MODEL_H, MODEL_W, modelParts, type PageModel } from "@/lib/model3d";
import { drawModelFrame, hitModel, modelButtons, modelView, placeLabels, type ModelButton, type ModelLabelBox } from "@/lib/model-page";
import type { Built, ModelStage } from "@/lib/model3d-render";
import { deletePaper, loadPaper, savePaper } from "@/lib/paper-store";
import { reportHtml, reportStats, reportTitle, type JournalEntry, type ReportAnalysis, type ReportRequest, type SessionReport } from "@/lib/session-report";
import { deleteReport, loadReports, saveReport } from "@/lib/report-store";
import { Recorder } from "@/lib/session-recorder";
import { roundStroke, type LogEvent } from "@/lib/session-log";
import { glanceDelay, KEPT, readManners, type Manners } from "@/lib/manners";
import { HostRoom, plainStroke } from "@/lib/host-room";
import { roomCode } from "@/lib/room-clock";
import { downloadBlob, fileStem, audioExt, loadRecording } from "@/lib/recording-store";
import { researchMode } from "@/lib/supabase/env";
import StudyToolsPanel, { BlockSurvey, type BlockKind, type BlockRun, type RoomInfo } from "./StudyToolsPanel";

type Tool = "pen" | "highlighter" | "line" | "arrow" | "rect" | "ellipse" | "eraser" | "hand" | "keep";
const SHAPE_TOOLS: Tool[] = ["line", "arrow", "rect", "ellipse"];
// The student's pens: dark ink first, then a few colours for marking up.
const INKS = ["#1f2a44", "#2563eb", "#dc2626", "#16a34a", "#7c3aed"];
const HIGHLIGHT = "rgba(250, 204, 21, 0.42)";
const PALETTE: { tool: Tool; label: string; key?: string; hint?: string; icon: React.ReactNode }[] = [
  { tool: "pen", label: "Pen", key: "p", hint: "hold still at the end of a stroke to straighten it", icon: <path d="M4 20l4-1 11-11-3-3L5 16l-1 4zM14 6l3 3" /> },
  { tool: "highlighter", label: "Highlighter", key: "i", icon: <path d="M5 19h6M9 15l-2 2 2 2 2-2zM9 15l7-9 3 3-8 8" /> },
  { tool: "line", label: "Line", key: "l", hint: "hold Shift to keep it level", icon: <path d="M5 19L19 5" /> },
  { tool: "arrow", label: "Arrow", key: "a", icon: <path d="M5 19L19 5M11 5h8v8" /> },
  { tool: "rect", label: "Box", key: "b", icon: <rect x="4.5" y="6.5" width="15" height="11" rx="1" /> },
  { tool: "ellipse", label: "Oval", key: "o", icon: <ellipse cx="12" cy="12" rx="8" ry="6" /> },
  { tool: "eraser", label: "Eraser", key: "e", icon: <path d="M8 19h11M5 15l8-9 6 6-7 7H9z" /> },
  { tool: "hand", label: "Move the page", key: "h", icon: <path d="M8 12V6a1.5 1.5 0 013 0v5V4.5a1.5 1.5 0 013 0V11V6a1.5 1.5 0 013 0v8c0 3-2 6-6 6-3 0-4-1-6-4l-2-3a1.5 1.5 0 012.5-1.5L8 13" /> },
  { tool: "keep", label: "Keep as a review card", key: "k", hint: "draw a loop around writing", icon: <path d="M6 4h12v16l-6-4-6 4z" /> },
];
type Mode = "study" | "review";
type KeepDraft = { image: string; prompt: string; concept: string };
type ReviewRun = { ids: string[]; index: number; suggested: Grade | null; revealed: boolean; done: number };

const GRADES: Grade[] = [1, 2, 3, 4] as Grade[];
type TutorState = "idle" | "thinking" | "speaking";

// One phrase's worth of tutor pen strokes. `born` is when the pen started, in
// performance.now() time; 0 means already fully written (e.g. restored), and
// Infinity means waiting to start with the voice.
// `marks` are passages it highlighted in a paper, shown as the pen starts.
type TutorInk = { id: string; plan: PenPlan; born: number; marks?: Box[]; rules?: Box[] };
// One spoken phrase of a turn: its words, its ink and its voice, and how far along it is.
// `region` is everything the phrase marks or draws; `figure` the whole of the figure it draws or adds to.
type Act = { beat: Beat; model: PageModel | null; ink: TutorInk | null; clip: Clip | null; region: Box | null; figure: Box | null; started: boolean; voiceDone: boolean; inkDone: boolean; said?: Extract<LogEvent, { type: "speech" }> };
// A turn being performed. Phrases keep arriving while earlier ones are spoken;
// each one's ink is drawn while its words are heard, and the next follows
// when both are done.
type Show = {
  trigger: TutorRequest["trigger"];
  // its number in the session recording, and when the model was asked
  turn: number;
  calledAt: number;
  lines: InkLine[];
  planner: TurnPlanner;
  acts: Act[];
  next: number;
  playing: Act | null;
  // between two phrases, taking a breath
  breathing: boolean;
  end: TurnEnd | null;
  // everything the turn has said, and the sentence being said (it can run over several phrases)
  said: string;
  sentence: string;
  // the caption as it stands
  shown: string;
  timers: ReturnType<typeof setTimeout>[];
  // what of the turn is kept in view, and the figure it is drawing
  region: Box | null;
  figure: Box | null;
};
// Which paper is open and where its pages start; the paper itself lives in IndexedDB.
type PaperRef = { id: string; title: string; x: number; y: number; w: number };
type SavedPage = { strokes: Stroke[]; tutorInk: TutorInk[]; problem: string; images?: PageImage[]; sims?: PageSim[]; models?: PageModel[]; paper?: PaperRef | null; guestInk?: Stroke[] };
// An open paper: its pages laid out in a column on the page.
type OpenPaper = { ref: PaperRef; data: Paper; pages: PageImage[]; digest: { text: string; truncated: boolean } };
const PAPER_W = 700;
const PAPER_GAP = 28;
// Reading a paper, the tutor waits longer before glancing at new writing.
const PAPER_WATCH_MS = 3500;

// What happened this session, logged when it wraps up.
// `journal` is the conversation, for the session report.
type SessionStats = { startedAt: number; turns: number; concepts: Record<string, { slips: number; solved: number }>; cards: string[]; journal: JournalEntry[] };
const newStats = (): SessionStats => ({ startedAt: Date.now(), turns: 0, concepts: {}, cards: [], journal: [] });
// Where the student double-tapped to point, in page coordinates.
type Focus = { world: [number, number]; at: number };
const FOCUS_MS = 8000;
// After the student moves the page, the tutor waits this long before moving it to show its writing.
const STEER_MS = 6000;

const STUDENT_INK = "#1f2a44";
const TUTOR_INK = "#c2410c";
// The tutor glances at the page this long after the pen lifts.
const WATCH_MS = 1500;
const STORAGE_KEY = "study-tutor:page:v2";

// What listens to the student: the browser's speech recognition (Conversation) or the live call (LiveVoice).
type Ear = { readonly active: boolean; start(): void; stop(): void; pause(): void; resume(): void };

export default function StudyCanvas({ account }: { account: Account | null }) {
  const pageKey = account ? `${STORAGE_KEY}:${account.userId}` : STORAGE_KEY;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const strokes = useRef<Stroke[]>([]);
  const paths = useRef(new Map<string, Path2D>());
  const tutorPaths = useRef(new Map<string, Path2D>());
  const tutorInk = useRef<TutorInk[]>([]);
  // Photos and PDF pages under the ink, and their decoded pictures.
  const images = useRef<PageImage[]>([]);
  const imageEls = useRef(new Map<string, HTMLImageElement>());
  // Simulations on the page, and when each one started playing.
  const sims = useRef<PageSim[]>([]);
  const simRuns = useRef(new Map<string, number>());
  // 3D models on the page. Each keeps its last frame on its own canvas; the
  // renderer (three.js, loaded only when a model first appears) redraws it while it moves.
  const models = useRef<PageModel[]>([]);
  const modelStage = useRef<ModelStage | null>(null);
  const modelLive = useRef(
    new Map<string, { built: Built | null; canvas: HTMLCanvasElement; t: number; explode: number; stale: boolean; labels: ModelLabelBox[]; buttons: ModelButton[]; raw: { id: string; text: string; x: number; y: number; focused: boolean }[] }>(),
  );
  const modelDrag = useRef<{ id: string; pointerId: number; x: number; y: number; moved: boolean } | null>(null);
  const loadingStage = useRef<Promise<typeof import("@/lib/model3d-render")> | null>(null);
  const tutorFont = useRef("cursive");
  const paper = useRef<OpenPaper | null>(null);
  const camera = useRef<Camera>({ x: -40, y: -40, z: 1 });
  // The turn the tutor is saying and drawing right now.
  const show = useRef<Show | null>(null);
  // A short line said while the tutor thinks ("let's see"), until its answer starts.
  const aside = useRef<{ clip: Clip; speaking: boolean } | null>(null);
  const glide = useRef<{ from: Camera; to: Camera; start: number } | null>(null);
  const drawing = useRef<{ stroke: Stroke; pointerId: number; simulate: boolean } | null>(null);
  const pointers = useRef(new Map<number, { x: number; y: number; type: string }>());
  const pinch = useRef<{ dist: number; cx: number; cy: number } | null>(null);
  const penSeen = useRef(false);
  const spaceHeld = useRef(false);
  // When the student last moved or zoomed the page themselves: the tutor's
  // camera leaves them be for a while after.
  const steered = useRef(0);
  const zoomLabel = useRef<HTMLButtonElement>(null);
  const dirty = useRef(true);
  const pauseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const changedSinceTutor = useRef(false);
  const undoStack = useRef<Stroke[][]>([]);
  // The ear in use: the live call (full duplex) when this server has it, otherwise the browser's.
  const ear = useRef<Ear | null>(null);
  const classicEar = useRef<Conversation | null>(null);
  const liveEar = useRef<LiveVoice | null>(null);
  const liveOk = useRef(false); // the server offers live voice and it has worked here
  const [liveOn, setLiveOn] = useState(false); // a live call is open
  const [liveWanted, setLiveWanted] = useState(true); // the student's choice (Live voice / Classic voice)
  const liveWantedRef = useRef(true);
  const [liveOffered, setLiveOffered] = useState(false); // this server has live voice
  const hearing = useRef(false);
  const inFlight = useRef<{ trigger: TutorRequest["trigger"]; speech: string | null; abort: AbortController; turn: number; calledAt: number } | null>(null);
  const lastPenAt = useRef(0);
  const stats = useRef<SessionStats>(newStats());
  const focus = useRef<Focus | null>(null);
  const lastTap = useRef<{ x: number; y: number; at: number; strokeId: string } | null>(null);
  const sessionId = useRef("");
  const lasso = useRef<[number, number][] | null>(null);
  // ---------- study tools: the session recording, a human tutor, manners, blocks ----------
  const recorder = useRef(new Recorder());
  const rec = () => recorder.current.log;
  const manners = useRef<Manners>(KEPT);
  const [mannersShown, setMannersShown] = useState<Manners>(KEPT);
  const [recordVoice, setRecordVoice] = useState(false);
  const recordVoiceRef = useRef(false);
  const [recInfo, setRecInfo] = useState<{ id: string; events: number; savedAt: number | null; error: string | null } | null>(null);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [toolsAllowed, setToolsAllowed] = useState(!researchMode || Boolean(account?.admin));
  // the human tutor's ink, live from their device
  const guestInk = useRef(new Map<string, Stroke>());
  const hostRoom = useRef<HostRoom | null>(null);
  const [room, setRoom] = useState<RoomInfo | null>(null);
  const [blocks, setBlocks] = useState<BlockRun | null>(null);
  const blocksRef = useRef<BlockRun | null>(null);
  const [blockSurvey, setBlockSurvey] = useState<{ n: number; of: number } | null>(null);
  // when the student's words began, for the recording
  const speechFrom = useRef<number | null>(null);

  const [tool, setTool] = useState<Tool>("pen");
  const [ink, setInk] = useState(INKS[0]);
  // Holding the pen still at the end of a stroke straightens it into a line, oval or box.
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [problem, setProblem] = useState("");
  const [tutorState, setTutorState] = useState<TutorState>("idle");
  const [caption, setCaption] = useState("Write your problem anywhere on the page. I'll be right here.");
  const [muted, setMuted] = useState(false);
  const [canListen, setCanListen] = useState(false);
  // The mic turns on with the first touch of the page, unless the student turned it off.
  const [micOnState, setMicOnState] = useState(false);
  const micOn = useRef(false);
  const setMicOn = (on: boolean) => {
    micOn.current = on;
    setMicOnState(on);
  };
  const micDeclined = useRef(false);
  const [heard, setHeard] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<Mode>("study");
  const [panelOpen, setPanelOpen] = useState(false);
  const [keepDraft, setKeepDraft] = useState<KeepDraft | null>(null);
  const [run, setRun] = useState<ReviewRun | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  // Session reports: the list, whether it is open, and one being made or just made.
  const [reports, setReports] = useState<SessionReport[] | null>(null);
  const [reporting, setReporting] = useState<"making" | SessionReport | null>(null);
  const [hasPhoto, setHasPhoto] = useState(false);
  const [paperTitle, setPaperTitle] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const paperInput = useRef<HTMLInputElement>(null);
  // The "Read" dialog: paste a poem or passage, or pick a PDF or text file.
  const [reading, setReading] = useState<{ title: string; text: string; kind: DocKind | "auto" } | null>(null);
  const [importing, setImporting] = useState(false);
  const photoInput = useRef<HTMLInputElement>(null);
  const { memory, memoryRef, update: updateMemory, storageFull, loaded } = useStudyMemory(account);

  // Re-check what's due every minute, as well as whenever cards change.
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 60_000);
    return () => clearInterval(id);
  }, []);
  const now = useMemo(() => new Date(), [memory, tick]); // eslint-disable-line react-hooks/exhaustive-deps
  const due = useMemo(() => dueCards(memory.cards, now), [memory, now]);
  const currentCard: ReviewCard | null = run ? (memory.cards.find((c) => c.id === run.ids[run.index]) ?? null) : null;

  const stateRef = useRef({ tutorState, problem, muted, mode, currentCard });
  stateRef.current = { tutorState, problem, muted, mode, currentCard };

  // ---------- persistence ----------
  useEffect(() => {
    sessionId.current = crypto.randomUUID();
    stats.current = newStats();
    setCanListen(speechInputSupported());
    classicEar.current = ear.current = new Conversation({
      onUtterance: (text) => {
        const log = rec();
        if (log) log.push({ t: log.now(speechFrom.current ?? undefined), type: "speech", who: "student", text, end: log.now() });
        speechFrom.current = null;
        // with a human tutor in the room the words are recorded, and the AI stays quiet
        if (!hostRoom.current && !blockSurveyOpen.current) askTutor("spoke", text);
      },
      onHearing: (h) => {
        if (h && !hearing.current && speechFrom.current == null) speechFrom.current = performance.now();
        hearing.current = h;
        setHeard(h);
      },
      onBlocked: (reason) => {
        micDeclined.current = true;
        setMicOn(false);
        setError(reason);
      },
    });
    // The live call: listens while it talks, so it can be interrupted and say "mm-hm".
    try {
      const v = localStorage.getItem("coink:voice") ?? new URLSearchParams(location.search).get("voice");
      if (v === "classic") {
        liveWantedRef.current = false;
        setLiveWanted(false);
      }
    } catch {
      // storage blocked: live by default
    }
    const live = new LiveVoice({
      onTurn: (text) => {
        if (!hostRoom.current && !blockSurveyOpen.current) askTutor("spoke", text);
      },
      onStudentLine: (text, start, end) => {
        const log = rec();
        if (log) log.push({ t: log.now(start), type: "speech", who: "student", text, end: log.now(end) });
      },
      onTutorLine: (text, start, end) => {
        // the voice's own words; a board turn's phrases are recorded with their beats
        if (show.current) return;
        const log = rec();
        if (log) log.push({ t: log.now(start), type: "speech", who: "tutor", text, end: log.now(end), aside: true, voice: "audio" });
        setCaption(text);
      },
      onHearing: (h) => {
        hearing.current = h;
        setHeard(h);
      },
      onBargeIn: () => {
        // they talked over the board turn: the phrase being drawn finishes, the rest never reaches the page
        const s = show.current;
        if (!s) return;
        const log = rec();
        if (log) log.push({ t: log.now(), type: "interrupt", by: "spoke", turn: s.turn, beat: s.playing ? s.acts.indexOf(s.playing) + 1 : null, during: "speaking" });
        stopShow();
        settle();
      },
      onStop: () => {
        const s = show.current;
        const log = rec();
        if (log && (s || inFlight.current)) log.push({ t: log.now(), type: "interrupt", by: "stop", turn: s?.turn ?? inFlight.current?.turn ?? null, beat: s?.playing ? s.acts.indexOf(s.playing) + 1 : null, during: s ? "speaking" : "thinking" });
        hush();
      },
      onState: (st) => {
        setLiveVoice(st === "live" ? live : null);
        setLiveOn(st === "live");
      },
      onEnded: (reason, fallback) => {
        setLiveVoice(null);
        setLiveOn(false);
        if (ear.current !== live) return;
        ear.current = classicEar.current;
        if (fallback) {
          // live voice doesn't work here: carry on with the browser's ear and the classic voice
          liveOk.current = false;
          if (reason) console.warn(`live voice: ${reason}`);
          if (micOn.current) ear.current?.start();
          return;
        }
        micOn.current = false;
        setMicOn(false);
        if (reason) setError(reason);
      },
    });
    live.watchBoard(() => Boolean(inFlight.current || show.current));
    liveEar.current = live;
    void liveAvailable().then((ok) => {
      liveOk.current = ok;
      setLiveOffered(ok);
      // the live call doesn't need the browser's speech recognition
      if (ok) setCanListen(true);
    });
    document.fonts?.ready.then(() => (dirty.current = true));
    tutorFont.current = `${getComputedStyle(document.documentElement).getPropertyValue("--font-tutor").trim() || "cursive"}, cursive`;
    restorePage();
    // Study tools: switches from the address (?break=overLine,inkAtOnce, ?tools=1), then the first recording.
    try {
      const q = new URLSearchParams(location.search);
      if (q.has("tools")) sessionStorage.setItem("coink:tools", q.get("tools") === "0" ? "0" : "1");
      if (q.has("break")) sessionStorage.setItem("coink:break", q.get("break") ?? "");
      if (sessionStorage.getItem("coink:tools") === "1") setToolsAllowed(true);
      const broken = readManners(sessionStorage.getItem("coink:break") ?? "");
      manners.current = broken;
      setMannersShown(broken);
    } catch {
      // storage blocked: the default manners
    }
    recorder.current.setMeta({ userId: account?.userId ?? null, participant: account?.participantCode ?? null, condition: account?.condition ?? null });
    recorder.current.onSaved = (file, error) => setRecInfo({ id: file.id, events: file.events.length, savedAt: file.savedAt, error });
    void startRecording();
    const onHide = () => void recorder.current.save(false);
    window.addEventListener("pagehide", onHide);
    // a live call is billed by the minute: hang up when the tab is hidden; the next touch of the page calls again
    const onVisible = () => {
      if (document.visibilityState !== "hidden" || ear.current !== liveEar.current || !liveEar.current?.active) return;
      liveEar.current.stop();
    };
    document.addEventListener("visibilitychange", onVisible);
    // the voices of the things said while thinking, fetched once so they come out at once
    const warm = setTimeout(() => !stateRef.current.muted && keepClips(ALL_LINES), 2500);
    // In research mode the account copy of the page wins, unless the tester
    // has already started writing before it arrived.
    if (account) {
      const before = strokes.current.length;
      loadCloud(account.userId, "page")
        .then((page) => {
          if (stateRef.current.mode !== "study" || strokes.current.length !== before || !page) return;
          applyPage(page as SavedPage);
          try {
            localStorage.setItem(pageKey, JSON.stringify(page));
          } catch {
            // Local copy is only a cache.
          }
        })
        .catch(() => {
          // Offline: the local copy is shown and syncs on the next save.
        });
    }
    return () => {
      clearTimeout(warm);
      window.removeEventListener("pagehide", onHide);
      document.removeEventListener("visibilitychange", onVisible);
      liveEar.current?.stop();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Starts this session's recording (and ends the last one): the page as it
  // stands is its first event.
  const startRecording = () =>
    recorder.current.begin(sessionId.current, manners.current, (log) => {
      log.tutor = hostRoom.current ? "human" : "ai";
      log.problem = stateRef.current.problem;
      const b = blocksRef.current;
      log.block = b ? { n: b.index + 1, of: b.order.length, label: b.order[b.index] } : null;
      log.snapshot(
        strokes.current.map((x) => ({ ...x, points: x.points })),
        [
          ...tutorInk.current.filter((t) => t.born !== Infinity).map((t) => ({ id: t.id, strokes: t.plan.strokes })),
          ...[...guestInk.current.values()].map((g) => ({ id: g.id, strokes: [{ points: g.points.map(([x, y]) => [x, y] as [number, number]), start: 0, end: 0, w: g.size }] })),
        ],
      );
      if (recordVoiceRef.current && !hostRoom.current) void recorder.current.startVoice().catch((e) => setError(e instanceof Error ? e.message : "The microphone could not be recorded."));
    });
  // A new session id means a new recording.
  const restartRecording = () => {
    void startRecording();
    hostRoom.current?.sendPage();
  };
  const blockSurveyOpen = useRef(false);

  const applyPage = (saved: SavedPage | null) => {
    const log = rec();
    if (log) log.erase("student", [...strokes.current.map((x) => x.id), ...tutorInk.current.map((t) => t.id), ...guestInk.current.keys()], "page");
    guestInk.current = new Map((saved?.guestInk ?? []).map((g) => [g.id, g]));
    strokes.current = saved?.strokes ?? [];
    tutorInk.current = (saved?.tutorInk ?? []).map((t) => ({ ...t, born: 0 }));
    setImages(saved?.images ?? []);
    sims.current = saved?.sims ?? [];
    simRuns.current.clear();
    setModels(saved?.models ?? []);
    setPaper(null);
    const ref = saved?.paper;
    if (ref)
      loadPaper(ref.id).then((data) => {
        if (data) setPaper(layoutPaper(data, ref));
        else setCaption(`Open "${ref.title}" again with Study a paper to keep reading it here.`);
      });
    paths.current.clear();
    tutorPaths.current.clear();
    setProblem(saved?.problem ?? "");
    undoStack.current = [];
    dirty.current = true;
    if (log)
      log.snapshot(
        strokes.current.map((x) => ({ ...x, points: x.points })),
        tutorInk.current.map((t) => ({ id: t.id, strokes: t.plan.strokes })),
      );
  };

  // The study page lives in storage; a review session uses a scratch page
  // and puts the study page back when it ends.
  const restorePage = () => {
    let saved: SavedPage | null = null;
    try {
      saved = JSON.parse(localStorage.getItem(pageKey) ?? "null");
    } catch {
      // A blocked or corrupt store just means a fresh page.
    }
    applyPage(saved);
  };

  // Mention due cards once, when the page opens, like a tutor starting with a warm-up.
  const greeted = useRef(false);
  useEffect(() => {
    if (greeted.current || !loaded) return;
    greeted.current = true;
    const n = dueCards(memoryRef.current.cards, new Date()).length;
    if (n) setCaption(`Welcome back. ${n} review card${n === 1 ? " is" : "s are"} due. Want to warm up with Review first?`);
  }, [loaded, memoryRef]);

  const save = useCallback(() => {
    if (stateRef.current.mode === "review") return;
    // ink for phrases not yet spoken isn't on the page yet
    const ink = tutorInk.current.filter((t) => t.born !== Infinity);
    const page: SavedPage = { strokes: strokes.current, tutorInk: ink, problem: stateRef.current.problem, images: images.current, sims: sims.current, models: models.current.map((m) => ({ ...m, shownAt: undefined })), paper: paper.current?.ref ?? null, guestInk: [...guestInk.current.values()] };
    const log = rec();
    if (log && log.problem !== stateRef.current.problem) {
      log.problem = stateRef.current.problem;
      log.push({ t: log.now(), type: "note", kind: "problem", text: log.problem });
    }
    if (account) saveCloud(account.userId, "page", page);
    try {
      localStorage.setItem(pageKey, JSON.stringify(page));
    } catch {
      // Storage is a convenience; the page keeps working without it.
    }
  }, [account, pageKey]);

  const layoutPaper = (data: Paper, ref: PaperRef): OpenPaper => {
    let y = ref.y;
    const pages = data.pages.map((p) => {
      const h = (ref.w * p.h) / p.w;
      const img: PageImage = { id: `paper:${data.id}:${p.n}`, src: p.src, x: ref.x, y, w: ref.w, h };
      y += h + PAPER_GAP;
      return img;
    });
    return { ref, data, pages, digest: paperDigest(data) };
  };
  const setPaper = (next: OpenPaper | null) => {
    paper.current = next;
    setPaperTitle(next?.ref.title ?? null);
    dirty.current = true;
  };
  // The paper's page boxes on the page, by page number.
  const paperPage = (n: number) => {
    const p = paper.current;
    const i = p ? p.data.pages.findIndex((pg) => pg.n === n) : -1;
    return p && i >= 0 ? p.pages[i] : null;
  };
  // What part of the page is on screen, in page coordinates.
  const viewBox = (): Box => {
    const c = canvasRef.current, cam = camera.current;
    return { x: cam.x, y: cam.y, w: (c?.clientWidth ?? 1200) / cam.z, h: (c?.clientHeight ?? 800) / cam.z };
  };
  const visiblePages = (): number[] => {
    const p = paper.current, v = viewBox();
    if (!p) return [];
    return p.data.pages
      .filter((_, i) => {
        const b = p.pages[i];
        return b.y < v.y + v.h - 80 / camera.current.z && b.y + b.h > v.y + 60 / camera.current.z && b.x < v.x + v.w && b.x + b.w > v.x;
      })
      .map((pg) => pg.n);
  };

  const setImages = (next: PageImage[]) => {
    images.current = next;
    for (const id of imageEls.current.keys()) if (!next.some((i) => i.id === id)) imageEls.current.delete(id);
    setHasPhoto(next.length > 0);
    dirty.current = true;
  };

  // The decoded picture for a page image, once it has loaded.
  const pictureFor = (img: PageImage): HTMLImageElement | null => {
    let el = imageEls.current.get(img.id);
    if (!el) {
      el = new Image();
      el.onload = () => (dirty.current = true);
      el.src = img.src;
      imageEls.current.set(img.id, el);
    }
    return el.complete && el.naturalWidth ? el : null;
  };
  // The 3D models' latest frames, as pictures the tutor can see.
  const modelPictures = (): LoadedPicture[] =>
    models.current.flatMap((m) => {
      const live = modelLive.current.get(m.id);
      if (!live?.built || live.canvas.width < 2 || (m.shownAt != null && m.shownAt > performance.now())) return [];
      const v = modelView(m);
      return [{ img: { id: `model:${m.id}`, src: "", ...v }, el: live.canvas }];
    });
  const loadedPictures = (): LoadedPicture[] => [
    ...images.current.flatMap((img) => {
      const el = pictureFor(img);
      return el ? [{ img, el }] : [];
    }),
    ...modelPictures(),
  ];
  // Pictures for a view of the page: paper pages, photos, and the models.
  const viewPictures = (): [PageImage[], (img: PageImage) => CanvasImageSource | null] => {
    const mp = modelPictures();
    const els = new Map(mp.map((p) => [p.img.id, p.el]));
    return [[...(paper.current?.pages ?? []), ...images.current, ...mp.map((p) => p.img)], (img) => els.get(img.id) ?? pictureFor(img)];
  };

  // ---------- rendering ----------
  const pathFor = useCallback((s: Stroke, simulate = false) => {
    let p = paths.current.get(s.id);
    if (!p || drawing.current?.stroke.id === s.id) {
      const outline = getStroke(s.points, {
        size: s.size,
        ...inkStyle(s),
        simulatePressure: simulate && !s.kind,
        last: drawing.current?.stroke.id !== s.id,
      });
      p = new Path2D();
      if (outline.length) {
        p.moveTo(outline[0][0], outline[0][1]);
        for (let i = 1; i < outline.length; i++) {
          const [x0, y0] = outline[i];
          const [x1, y1] = outline[(i + 1) % outline.length];
          p.quadraticCurveTo(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
        }
        p.closePath();
      }
      paths.current.set(s.id, p);
    }
    return p;
  }, []);

  useEffect(() => {
    let raf = 0;
    let lastFrame = performance.now();
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      const dt = Math.min(0.1, (now - lastFrame) / 1000);
      lastFrame = now;
      const modelsMoving = models.current.length ? stepModels(now, dt, viewBox()) : false;
      const canvas = canvasRef.current;
      if (!canvas) return;
      if (glide.current) {
        const g = glide.current;
        const f = Math.min(1, (now - g.start) / (g.to.z === g.from.z ? 450 : 800));
        const e = f * f * (3 - 2 * f);
        // zoom about the point that ends up fixed, so the move reads as one smooth motion
        const z = g.from.z * Math.pow(g.to.z / g.from.z, e);
        const k = g.to.z === g.from.z ? e : (1 / g.from.z - 1 / z) / (1 / g.from.z - 1 / g.to.z);
        camera.current = { x: g.from.x + (g.to.x - g.from.x) * k, y: g.from.y + (g.to.y - g.from.y) * k, z };
        if (f === 1) glide.current = null;
        dirty.current = true;
      }
      const animating = modelsMoving || models.current.some((m) => m.shownAt != null && m.shownAt <= now && !modelLive.current.get(m.id)?.built) || simRuns.current.size > 0 || tutorInk.current.some((t) => t.born > 0 && t.born !== Infinity && now - t.born < t.plan.duration + 50);
      if (!dirty.current && !animating) return;
      dirty.current = false;
      if (zoomLabel.current) zoomLabel.current.textContent = `${Math.round(camera.current.z * 100)}%`;

      const dpr = window.devicePixelRatio || 1;
      const { clientWidth: w, clientHeight: h } = canvas;
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr;
        canvas.height = h * dpr;
      }
      const ctx = canvas.getContext("2d")!;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);
      const cam = camera.current;
      drawPaper(ctx, cam, w, h);

      ctx.setTransform(dpr * cam.z, 0, 0, dpr * cam.z, -cam.x * cam.z * dpr, -cam.y * cam.z * dpr);
      for (const img of paper.current?.pages ?? []) drawPicture(ctx, img, pictureFor(img), cam.z);
      for (const img of images.current) drawPicture(ctx, img, pictureFor(img), cam.z);
      drawModels(ctx, now);
      for (const sim of sims.current) {
        const start = simRuns.current.get(sim.id);
        const t = start == null ? null : (now - start) / 1000;
        drawSim(ctx, sim, t, tutorFont.current, cam.z);
        if (t != null && t >= runSeconds(sim.spec)) {
          simRuns.current.delete(sim.id);
          setTimeout(() => finishSim(sim), 0);
        }
      }
      // highlighter under the writing, then the writing
      for (const pass of [true, false])
        for (const s of strokes.current) {
          if ((s.kind === "highlight") !== pass) continue;
          ctx.fillStyle = s.color;
          ctx.fill(pathFor(s, drawing.current?.stroke.id === s.id ? drawing.current.simulate : false));
        }
      for (const t of tutorInk.current) drawTutorInk(ctx, t, now, tutorPaths.current);
      // the human tutor's ink, in the tutor's colour
      for (const g of guestInk.current.values()) {
        ctx.fillStyle = g.color;
        ctx.fill(pathFor(g, g.points.every((q) => q[2] === 0.5)));
      }
      rec()?.view(cam, w, h);
      hostRoom.current?.view(cam, w, h);
      if (focus.current && Date.now() - focus.current.at < FOCUS_MS) {
        const [fx, fy] = focus.current.world;
        ctx.save();
        ctx.strokeStyle = "rgba(37, 99, 235, 0.7)";
        ctx.lineWidth = 2 / cam.z;
        ctx.beginPath();
        ctx.arc(fx, fy, 14 / cam.z, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
      if (lasso.current && lasso.current.length > 1) {
        ctx.save();
        ctx.strokeStyle = "rgba(37, 99, 235, 0.8)";
        ctx.lineWidth = 1.5 / cam.z;
        ctx.setLineDash([6 / cam.z, 5 / cam.z]);
        ctx.beginPath();
        lasso.current.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        ctx.stroke();
        ctx.restore();
      }
    };
    raf = requestAnimationFrame(frame);
    const onResize = () => (dirty.current = true);
    window.addEventListener("resize", onResize);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", onResize);
    };
  }, [pathFor]);

  // ---------- tutor ----------
  const askTutor = useCallback(
    async (trigger: TutorRequest["trigger"], speech: string | null = null, watched: string | null = null) => {
      // A human tutor has the pen, or the learner is rating a block: the AI tutor stays out of it.
      if (hostRoom.current || blockSurveyOpen.current) return;
      const busy = inFlight.current;
      if (busy) {
        // A glance at the page waits its turn; the student's own words never do.
        if (trigger === "pause") return;
        busy.abort.abort();
        // If they spoke twice before the tutor answered, it hears both.
        if (busy.speech && trigger === "spoke") speech = `${busy.speech} ${speech ?? ""}`.trim();
      }
      if (pauseTimer.current) clearTimeout(pauseTimer.current);
      const lines = groupLines(strokes.current.filter((s) => s.kind !== "highlight"));
      if (!lines.length && !speech && !watched && !stateRef.current.problem.trim() && !images.current.length && !paper.current) return;
      const log = rec();
      if (trigger !== "pause") {
        // what this cut short, for the recording
        if (log && busy) log.push({ t: log.now(), type: "interrupt", by: trigger, turn: busy.turn, beat: null, during: "thinking" });
        else if (log && show.current?.playing) log.push({ t: log.now(), type: "interrupt", by: trigger, turn: show.current.turn, beat: show.current.acts.indexOf(show.current.playing) + 1, during: "speaking" });
        stopShow();
        stopSpeaking();
        quietAside();
      } else if (show.current) return; // never glance while still talking

      if (trigger !== "pause") noteStudent(trigger, speech, watched);
      // the phrases of a turn nobody asked for out loud don't answer a delegation of the live voice
      if (trigger !== "spoke") liveEar.current?.setDelegation(null);
      const abort = new AbortController();
      const turn = log?.nextTurn() ?? 0;
      const calledAt = performance.now();
      if (log) {
        const f = trigger === "pause" ? null : focusOn(lines);
        log.push({ t: log.now(), type: "trigger", turn, trigger, speech, focus: f });
        log.push({ t: log.now(), type: "model_call", turn, trigger, lines: lines.length });
      }
      const mine = { trigger, speech, abort, turn, calledAt };
      inFlight.current = mine;
      changedSinceTutor.current = false;
      setTutorState("thinking");
      setError(null);
      // Something natural, said at once while the answer is worked out, unless the answer starts first.
      // (the live voice says its own, in its own words)
      const line = trigger === "pause" || stateRef.current.muted || liveVoiceOn() ? null : thinkingAloud(trigger, speech, paper.current?.ref.title ?? null);
      if (line) {
        const clip = keptClip(line.text);
        setTimeout(() => {
          if (inFlight.current !== mine || show.current?.acts.some((a) => a.started)) return clip.stop();
          sayAside(clip, line.text);
        }, line.after);
      }
      try {
        const res = await fetch("/api/tutor", {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: abort.signal,
          body: JSON.stringify({
            sessionId: sessionId.current,
            mode: stateRef.current.mode,
            review:
              stateRef.current.mode === "review" && stateRef.current.currentCard
                ? {
                    concept: stateRef.current.currentCard.concept,
                    answerText: stateRef.current.currentCard.answerText,
                    answerImage: stateRef.current.currentCard.answerImage,
                  }
                : null,
            weakSpots: weakSpots(memoryRef.current, new Date()),
            problem: stateRef.current.problem,
            trigger,
            speech,
            watched,
            manners: manners.current,
            idleSeconds: lastPenAt.current ? (Date.now() - lastPenAt.current) / 1000 : undefined,
            focus: trigger === "pause" ? null : focusOn(lines),
            hasPhoto: images.current.length > 0,
            models: models.current
              .filter((m) => m.shownAt == null || m.shownAt <= performance.now())
              .map((m) => ({ title: m.spec.title ?? m.spec.kind, parts: modelLive.current.get(m.id)?.built?.parts.map((p) => p.id) ?? modelParts(m.spec), view: m.state.view })),
            paper: paper.current
              ? {
                  title: paper.current.ref.title,
                  text: paper.current.digest.text,
                  truncated: paper.current.digest.truncated,
                  visiblePages: visiblePages(),
                  pointedAt: trigger === "pause" ? null : sentenceAt(),
                  kind: paper.current.data.kind ?? "paper",
                }
              : null,
            lines: lines.map((l) => ({ id: l.id, tokens: l.tokens.length })),
            ...(paper.current
              ? {
                  pageImage: renderViewImage(viewBox(), ...viewPictures(), strokes.current, tutorInk.current),
                  tokenImage: renderPageImages(strokes.current, lines).tokenImage,
                }
              : renderPageImages(strokes.current, lines, loadedPictures())),
          } satisfies TutorRequest),
        });
        if (inFlight.current !== mine) return;
        const answered = () => {
          stats.current.turns++;
          if (trigger !== "pause" && focus.current) {
            focus.current = null; // the pointing has been answered
            dirty.current = true;
          }
        };
        if (!res.ok || !res.body || !(res.headers.get("content-type") ?? "").includes("ndjson")) {
          // a whole turn at once: an error, or a canned reply such as the daily limit
          const data = (await res.json()) as Partial<PublicTurn> & { error?: string };
          if (inFlight.current !== mine) return;
          inFlight.current = null;
          answered();
          if (!res.ok && !data.say) throw new Error(data.error ?? `Tutor error ${res.status}`);
          if (trigger === "pause" && hearing.current && !manners.current.speakAtOnce) {
            if (log) log.push({ t: log.now(), type: "turn_dropped", turn, why: "student started speaking" });
            return settle();
          }
          const s = beginShow(trigger, lines, turn, calledAt);
          for (const b of data.beats ?? []) addBeat(s, b);
          endShow(s, data as TurnEnd);
          return;
        }
        // The turn arrives phrase by phrase; the first is spoken while the rest is still being written.
        answered();
        let s: Show | null = null;
        // voices fetched for phrases whose ink is still coming
        const ahead = new Map<string, Clip>();
        try {
          for await (const event of readLines(res.body)) {
            if (inFlight.current !== mine) return;
            const e = event as { upcoming?: string; beat?: Beat; turn?: TurnEnd; error?: string };
            if (e.error) throw new Error(e.error);
            if (e.upcoming) {
              if (!stateRef.current.muted && !ahead.has(e.upcoming) && !(trigger === "pause" && hearing.current)) ahead.set(e.upcoming, prepareClip(e.upcoming));
              continue;
            }
            if (!s && (e.beat || e.turn)) {
              // Don't talk over a student who started speaking while we looked.
              if (trigger === "pause" && hearing.current && !manners.current.speakAtOnce) {
                abort.abort();
                inFlight.current = null;
                if (log) log.push({ t: log.now(), type: "turn_dropped", turn, why: "student started speaking" });
                return settle();
              }
              s = beginShow(trigger, lines, turn, calledAt);
            }
            if (s && e.beat) addBeat(s, e.beat, ahead);
            else if (s && e.turn) endShow(s, e.turn);
          }
        } finally {
          for (const c of ahead.values()) c.stop();
        }
        if (inFlight.current === mine) inFlight.current = null;
        if (!s) {
          if (log) log.push({ t: log.now(), type: "model_end", turn, move: "wait", beats: 0, ms: Math.round(performance.now() - calledAt) });
          return settle();
        }
        // the stream broke off before the end of the turn: finish what was said
        if (!s.end) endShow(s, { move: "ask_plan", say: s.acts.map((a) => a.beat.say).join(" "), simulate: null, skill: { concept: "", evidence: "none" }, card: null, review_result: null });
      } catch (e) {
        if (abort.signal.aborted) return; // replaced by a newer turn
        if (inFlight.current === mine) inFlight.current = null;
        if (log) log.push({ t: log.now(), type: "model_error", turn, error: e instanceof Error ? e.message.slice(0, 200) : "unreachable" });
        setError(e instanceof Error ? e.message : "The tutor could not be reached.");
        if (show.current?.acts.length) {
          // say what has arrived, then stop
          const s = show.current;
          if (!s.end) endShow(s, { move: "ask_plan", say: s.acts.map((a) => a.beat.say).join(" "), simulate: null, skill: { concept: "", evidence: "none" }, card: null, review_result: null });
        } else {
          stopShow();
          settle();
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  // The paper sentence the student double-tapped, if they did so recently.
  const sentenceAt = (): string | null => {
    const f = focus.current, p = paper.current;
    if (!f || !p || Date.now() - f.at > FOCUS_MS) return null;
    const [x, y] = f.world;
    let best: { id: string; d: number } | null = null;
    p.data.pages.forEach((pg, i) => {
      const at = p.pages[i];
      if (x < at.x || x > at.x + at.w || y < at.y || y > at.y + at.h) return;
      const u = (x - at.x) / at.w, v = (y - at.y) / at.h;
      for (const sn of pg.sentences)
        for (const b of sn.boxes) {
          const d = Math.max(0, b.x - u, u - (b.x + b.w)) + Math.max(0, b.y - v, v - (b.y + b.h)) * 2;
          if (!best || d < best.d) best = { id: sn.id, d };
        }
    });
    const found = best as { id: string; d: number } | null;
    return found && found.d < 0.02 ? found.id : null;
  };

  // The line and token the student pointed at, if they did so recently.
  const focusOn = (lines: InkLine[]): TutorRequest["focus"] => {
    const f = focus.current;
    if (!f || Date.now() - f.at > FOCUS_MS) return null;
    const [x, y] = f.world;
    let best: { line: InkLine; d: number } | null = null;
    for (const l of lines) {
      const d = Math.max(0, l.box.y - y, y - (l.box.y + l.box.h)) + Math.max(0, l.box.x - x, x - (l.box.x + l.box.w)) * 0.3;
      if (!best || d < best.d) best = { line: l, d };
    }
    if (!best || best.d > 60) return null;
    let token: number | null = null, td = Infinity;
    for (const t of best.line.tokens) {
      const d = Math.hypot(t.box.x + t.box.w / 2 - x, t.box.y + t.box.h / 2 - y);
      if (d < td) [token, td] = [t.n, d];
    }
    return { line_id: best.line.id, token: td < 80 ? token : null };
  };

  // ---------- performing a turn ----------
  // The short line said while thinking. The answer's first phrase waits for it to end.
  const sayAside = (clip: Clip, text: string) => {
    quietAside();
    const mine = { clip, speaking: false };
    aside.current = mine;
    let said: Extract<LogEvent, { type: "speech" }> | null = null;
    clip.play(
      () => {
        if (aside.current !== mine) return;
        const log = rec();
        if (log) said = log.push({ t: log.now(), type: "speech", who: "tutor", text, end: null, aside: true, voice: "audio" });
        mine.speaking = true;
        setTutorState("speaking");
        stateRef.current.tutorState = "speaking";
        ear.current?.pause();
        setCaption(text);
      },
      () => {
        const log = rec();
        if (said && said.end == null && log) said.end = log.now();
        if (aside.current !== mine) return;
        aside.current = null;
        const s = show.current;
        if (s && !s.playing && !s.breathing) {
          // a breath, then the answer
          s.breathing = true;
          later(s, () => playNext(s), 160);
        } else if (!s && inFlight.current) {
          setTutorState("thinking");
          stateRef.current.tutorState = "thinking";
        } else if (!s) settle();
      },
    );
    // a line that can't be said right away isn't worth waiting for
    setTimeout(() => {
      if (aside.current !== mine || mine.speaking) return;
      quietAside();
      const s = show.current;
      if (s && !s.playing && !s.breathing) playNext(s);
    }, 1200);
  };
  const quietAside = () => {
    aside.current?.clip.stop();
    aside.current = null;
  };

  const beginShow = (trigger: TutorRequest["trigger"], lines: InkLine[], turn = 0, calledAt = performance.now()): Show => {
    stopShow();
    const cam = camera.current;
    const p = paper.current;
    const planner = new TurnPlanner(lines, Math.floor(Math.random() * 2 ** 31), {
      avoid: [
        ...tutorInk.current.flatMap((t) => (p && t.plan.parts ? t.plan.parts : t.plan.box ? [t.plan.box] : [])),
        // models and simulations already on the page keep their place
        ...models.current.map((m) => ({ x: m.x, y: m.y, w: m.w, h: m.h })),
        ...sims.current.map((m) => ({ x: m.x, y: m.y, w: m.w, h: m.h })),
      ],
      origin: { x: cam.x + 70 / cam.z, y: cam.y + 80 / cam.z },
      // the caption panel covers the bottom of the screen
      column: p ? { x: p.ref.x + p.ref.w + 70, top: Math.max(p.ref.y, cam.y + 80 / cam.z), bottom: cam.y + viewBox().h - 180 / cam.z } : undefined,
      size: p ? 19 : undefined,
      overLearner: manners.current.overLine,
    });
    const s: Show = { trigger, turn, calledAt, lines, planner, acts: [], next: 0, playing: null, breathing: false, end: null, said: "", sentence: "", shown: "", timers: [], region: null, figure: null };
    show.current = s;
    return s;
  };

  const later = (s: Show, fn: () => void, ms: number) => {
    s.timers.push(setTimeout(() => show.current === s && fn(), Math.max(0, ms)));
  };

  // A phrase has arrived: plan its ink and fetch its voice now (unless it is
  // already coming), so both are ready when its turn comes.
  const addBeat = (s: Show, beat: Beat, ahead?: Map<string, Clip>) => {
    if (show.current !== s) return;
    // Passages it points at in the paper, in page coordinates.
    const marks: Mark[] = beat.highlights.flatMap((h) => {
      const found = paper.current ? findSentence(paper.current.data, h.ref) : null;
      const at = found ? paperPage(found.page.n) : null;
      if (!found || !at) return [];
      // just the word or phrase it names, when it names one
      const exact = h.quote ? phraseBoxes(found.sentence, h.quote) : null;
      const boxes = (exact ?? found.sentence.boxes).map((b) => ({ x: at.x + b.x * at.w - 2, y: at.y + b.y * at.h - 1, w: b.w * at.w + 4, h: b.h * at.h + 2 }));
      return boxes.length ? [{ boxes, kind: h.kind, note: h.note, edge: at.x + at.w }] : [];
    });
    // a 3D model goes on the page first, so this phrase's ink keeps clear of it
    const model = beat.model ? placeModel(s, beat.model) : null;
    const plan = s.planner.plan({
      annotations: beat.annotations,
      marks,
      write: beat.write,
      figures: beat.draw ? [beat.draw] : [],
      continueFigure: beat.continue_figure,
    });
    const rects = marks.filter((m) => m.kind === "highlight").flatMap((m) => m.boxes);
    // Paper lines sit close together, so an underline is a neat rule just under the baseline (boxes run to 1.2× the font height).
    const rules = marks.filter((m) => m.kind === "underline").flatMap((m) => m.boxes.map((b) => ({ x: b.x, y: b.y + (b.h - 2) / 1.2 + 2, w: b.w, h: 1.6 })));
    let ink: TutorInk | null = null;
    if (plan.strokes.length || rects.length || rules.length) {
      ink = { id: crypto.randomUUID(), plan, born: Infinity, marks: rects, rules };
      tutorInk.current.push(ink);
    }
    const region = [...marks.flatMap((m) => m.boxes), ...(plan.box ? [plan.box] : []), ...(model ? [{ x: model.x, y: model.y, w: model.w, h: model.h }] : [])].reduce<Box | null>((a, b) => (a ? unionBox(a, b) : b), null);
    let clip = ahead?.get(beat.say) ?? null;
    ahead?.delete(beat.say);
    if (!clip && beat.say && (!stateRef.current.muted || liveVoiceOn())) clip = prepareClip(beat.say);
    s.acts.push({ beat, model, ink, clip, region, figure: plan.figure ?? null, started: false, voiceDone: false, inkDone: !ink });
    const log = rec();
    if (log)
      log.push({
        t: log.now(),
        type: "model_beat",
        turn: s.turn,
        beat: s.acts.length,
        say: beat.say,
        ink: [
          ...beat.write.map((w) => `write ${w}`),
          ...(beat.draw ? [`draw ${beat.draw.kind}`] : []),
          ...beat.annotations.map((a) => `${a.kind} ${a.line_id}${a.from_token != null ? `#${a.from_token}${a.to_token != null && a.to_token !== a.from_token ? `-${a.to_token}` : ""}` : ""}${a.text ? ` "${a.text}"` : ""}`),
          ...beat.highlights.map((h) => `${h.kind} ${h.ref}`),
          ...(beat.model ? ["model"] : []),
        ],
      });
    // the answer came before the line said while thinking could start: skip that line
    if (aside.current && !aside.current.speaking) quietAside();
    if (!s.playing && !s.breathing && !aside.current) playNext(s);
  };

  // The rest of the turn is known: what it teaches about the student, and any simulation.
  const endShow = (s: Show, end: TurnEnd) => {
    if (show.current !== s || s.end) return;
    s.end = end;
    const log = rec();
    if (log) log.push({ t: log.now(), type: "model_end", turn: s.turn, move: end.move, beats: s.acts.length, ms: Math.round(performance.now() - s.calledAt) });
    if (end.simulate) placeSim(end.simulate, s.lines);
    if (!s.playing && s.next >= s.acts.length) finishShow(s);
  };

  const playNext = (s: Show) => {
    if (show.current !== s) return;
    const act = s.acts[s.next];
    s.breathing = false;
    if (!act) {
      // caught up: the next phrase is still being written, or the turn is over
      s.playing = null;
      if (s.end) finishShow(s);
      return;
    }
    s.next++;
    s.playing = act;
    setTutorState("speaking");
    stateRef.current.tutorState = "speaking";
    ear.current?.pause();
    follow(s, act);
    const words = act.beat.say;
    const begin = (ms: number | null) => {
      if (act.started || show.current !== s) return;
      act.started = true;
      const speaking = words ? (ms ?? speechMs(words)) : 0;
      const log = rec();
      const beatNo = s.acts.indexOf(act) + 1;
      if (log && words) act.said = log.push({ t: log.now(), type: "speech", who: "tutor", text: words, end: null, turn: s.turn, beat: beatNo, voice: act.clip ? "audio" : "silent" });
      // the model appears, and the part named lights up, as the words begin
      if (act.model) act.model.shownAt = performance.now();
      const target = act.model ?? models.current.at(-1);
      if (target && (act.beat.model_focus !== null || act.beat.model_view)) setModelView(target, act.beat.model_view, act.beat.model_focus ?? undefined);
      if (act.ink) {
        // the pen keeps pace so the phrase's ink is done about when its words are
        if (words) act.ink.plan = retime(act.ink.plan, Math.min(1, speaking / Math.max(1, act.ink.plan.duration)));
        // the switch that breaks "the hand takes time": all of the phrase's ink at once
        if (manners.current.inkAtOnce) act.ink.plan = { ...act.ink.plan, strokes: act.ink.plan.strokes.map((x) => ({ ...x, start: 0, end: 0 })), duration: 0 };
        act.ink.born = performance.now();
        if (log)
          log.push({
            t: log.now(act.ink.born),
            type: "tutor_ink",
            id: act.ink.id,
            turn: s.turn,
            beat: beatNo,
            strokes: act.ink.plan.strokes.map(roundStroke),
            duration: Math.round(act.ink.plan.duration),
            ...(act.ink.marks?.length ? { marks: act.ink.marks } : {}),
            ...(act.ink.rules?.length ? { rules: act.ink.rules } : {}),
            ...(manners.current.inkAtOnce ? { atOnce: true } : {}),
          });
        later(s, () => {
          act.inkDone = true;
          after(s, act);
        }, act.ink.plan.duration);
      }
      fillCaption(s, words, speaking, () => act.voiceDone);
      if (!act.clip) later(s, () => {
        act.voiceDone = true;
        endSaid(act);
        after(s, act);
      }, speaking);
      dirty.current = true;
    };
    if (act.clip) {
      act.clip.play(begin, () => {
        act.voiceDone = true;
        begin(0);
        endSaid(act);
        // the words are all said, whatever the estimate was
        if (show.current === s) setCaption(s.shown);
        after(s, act);
      });
      // the voice never came: go on without it
      later(s, () => {
        if (act.started) return;
        act.clip?.stop();
        act.clip = null;
        act.voiceDone = false;
        begin(null);
      }, 7000);
    } else begin(null);
  };

  // The phrase's words are all said: its end, in the recording.
  const endSaid = (act: Act) => {
    const log = rec();
    if (log && act.said && act.said.end == null) act.said.end = log.now();
  };

  // A phrase is over once its words and its ink both are; a breath, then the next.
  const after = (s: Show, act: Act) => {
    if (show.current !== s || s.playing !== act || !act.voiceDone || !act.inkDone) return;
    s.playing = null;
    s.breathing = true;
    save();
    later(s, () => playNext(s), 160);
  };

  // The caption shows the sentence being said, filling in word by word as the
  // words are spoken (until `over`, when the voice has said them all).
  const fillCaption = (s: Show, text: string, ms: number, over: () => boolean) => {
    const words = text.split(/\s+/).filter(Boolean);
    if (!words.length) return;
    s.said = `${s.said} ${text}`.trim();
    const before = s.sentence;
    s.shown = `${before} ${text}`.trim();
    s.sentence = /[.?!]["'”’)]*$/.test(text.trim()) ? "" : s.shown;
    const total = words.reduce((n, w) => n + w.length + 1, 0);
    let at = 0;
    words.forEach((w, i) => {
      later(s, () => !over() && setCaption(`${before} ${words.slice(0, i + 1).join(" ")}`.trim()), (at / total) * ms * 0.92);
      at += w.length + 1;
    });
  };

  // Keeps what the turn draws in view: all of it while that is still readable,
  // otherwise the figure being drawn and the newest marks.
  const follow = (s: Show, act: Act) => {
    if (!act.region) return;
    if (act.figure) s.figure = act.figure;
    const canvas = canvasRef.current;
    const readable = (b: Box) => !canvas || Math.min((canvas.clientWidth - 80) / b.w, (canvas.clientHeight - 260) / b.h) >= 0.8;
    const all = s.region ? unionBox(s.region, act.region) : act.region;
    const drawing = s.figure ? unionBox(s.figure, act.region) : act.region;
    s.region = readable(all) ? all : readable(drawing) ? drawing : act.region;
    reveal(s.region, Boolean(paper.current));
  };

  const finishShow = (s: Show) => {
    if (show.current !== s || !s.end) return;
    show.current = null;
    s.timers.forEach(clearTimeout);
    const end = s.end;
    if (s.shown) setCaption(s.shown);
    noteTutor(s, end);
    remember(end);
    if (s.trigger === "wrap_up") {
      makeReport();
      void recorder.current.save(true);
      const st = stats.current;
      logEvent(
        account,
        "session_finished",
        { minutes: Math.round((Date.now() - st.startedAt) / 60000), turns: st.turns, concepts: st.concepts, cards: st.cards.length },
        sessionId.current,
      );
    }
    dirty.current = true;
    save();
    settle();
  };

  // Cuts the turn short: the phrase being drawn finishes, the rest never reaches the page.
  const stopShow = () => {
    const s = show.current;
    if (!s) return;
    show.current = null;
    s.timers.forEach(clearTimeout);
    for (const a of s.acts) {
      a.clip?.stop();
      endSaid(a);
    }
    tutorInk.current = tutorInk.current.filter((t) => t.born !== Infinity);
    if (s.shown) setCaption(s.shown);
    noteTutor(s, null);
    dirty.current = true;
    save();
  };

  // ---------- the session's record ----------
  // What the student said or did to start a turn.
  const noteStudent = (trigger: TutorRequest["trigger"], speech: string | null, watched: string | null) => {
    const text =
      speech?.trim() ||
      (trigger === "asked" ? pointedAt() : trigger === "wrap_up" ? "Let's finish here." : trigger === "watched" ? `Played the simulation. ${watched ?? ""}`.trim() : trigger === "paper_opened" ? `Opened “${paper.current?.ref.title ?? "a paper"}”.` : "");
    if (!text) return;
    const journal = stats.current.journal;
    const last = journal.at(-1);
    // said again before the tutor answered: the turn heard both, so keep them as one
    if (last?.who === "student" && trigger === "spoke" && text.startsWith(last.text)) journal.pop();
    journal.push({ at: Date.now(), who: "student", text, trigger });
  };

  // Asking with no words: pointing at a passage or at their writing, or the "I'm stuck" button.
  const pointedAt = () => {
    const ref = sentenceAt();
    const found = ref && paper.current ? findSentence(paper.current.data, ref) : null;
    if (found) return `Pointed at this passage (page ${found.page.n}): “${found.sentence.text}”`;
    if (focus.current && Date.now() - focus.current.at < FOCUS_MS) return "Pointed at my writing.";
    return "I'm stuck.";
  };

  // What the tutor said, pointed at and drew in a turn, as far as it got, and
  // a picture of that part of the board when it finished.
  const noteTutor = (s: Show, end: TurnEnd | null) => {
    const acts = s.acts.filter((a) => a.started);
    const text = acts.map((a) => a.beat.say).join(" ").trim();
    if (!text && !acts.some((a) => a.ink)) return;
    const p = paper.current;
    const highlights = acts.flatMap((a) =>
      a.beat.highlights.flatMap((h) => {
        const found = p ? findSentence(p.data, h.ref) : null;
        return found ? [{ ref: h.ref, note: h.note ?? null, text: found.sentence.text, page: found.page.n }] : [];
      }),
    );
    const region = acts.map((a) => a.region).reduce<Box | null>((u, b) => (b ? (u ? unionBox(u, b) : b) : u), null);
    let picture: string | undefined;
    if (region) {
      // a little room round it, and never so small a crop that a line of writing fills the picture
      const w = Math.max(region.w + 60, 620), h = Math.max(region.h + 60, 240);
      try {
        picture = renderViewImage({ x: region.x + region.w / 2 - w / 2, y: region.y + region.h / 2 - h / 2, w, h }, ...viewPictures(), strokes.current, tutorInk.current, 900);
      } catch {
        // a picture is a nicety; the words are the record
      }
    }
    stats.current.journal.push({ at: Date.now(), who: "tutor", text, trigger: s.trigger, move: end?.move, concept: end?.skill?.concept || undefined, evidence: end?.skill?.evidence, highlights, picture });
  };

  // The whole session as a report: the conversation and pictures from here,
  // the analysis from the model. Kept on this device, ready to open or download.
  const makeReport = async () => {
    const st = stats.current;
    const journal = [...st.journal];
    if (!journal.length) {
      flash("Talk with the tutor first, then there's something to report.");
      return;
    }
    setReporting("making");
    const p = paper.current;
    const ink = [...strokes.current.flatMap((x) => x.points), ...tutorInk.current.flatMap((t) => (t.born === Infinity ? [] : t.plan.strokes.flatMap((x) => x.points)))];
    let board: string | null = null;
    if (ink.length) {
      const m = 40;
      const x0 = Math.min(...ink.map((q) => q[0])) - m, y0 = Math.min(...ink.map((q) => q[1])) - m;
      const x1 = Math.max(...ink.map((q) => q[0])) + m, y1 = Math.max(...ink.map((q) => q[1])) + m;
      try {
        board = renderViewImage({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, ...viewPictures(), strokes.current, tutorInk.current, 1600);
      } catch {
        board = null;
      }
    }
    const request: ReportRequest = {
      startedAt: st.startedAt,
      endedAt: Date.now(),
      problem: stateRef.current.problem,
      paper: p ? { title: p.ref.title, text: p.digest.text } : null,
      journal: journal.map(({ picture: _p, ...e }) => e),
      concepts: st.concepts,
      cards: st.cards,
    };
    let analysis: ReportAnalysis | null = null;
    try {
      const res = await fetch("/api/report", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) });
      const data = (await res.json()) as { analysis?: ReportAnalysis; error?: string };
      analysis = data.analysis ?? null;
      if (!analysis) flash(data.error ?? "The analysis didn't come through; the report has the conversation.");
    } catch {
      flash("The analysis didn't come through; the report has the conversation.");
    }
    const passages: SessionReport["passages"] = {};
    for (const ref of [...(analysis?.reread ?? []).map((r) => r.ref), ...journal.flatMap((e) => (e.highlights ?? []).map((h) => h.ref))]) {
      const found = p ? findSentence(p.data, ref.replace(/[[\]]/g, "")) : null;
      if (found) passages[ref] = { text: found.sentence.text, page: found.page.n };
    }
    const report: SessionReport = {
      id: crypto.randomUUID(),
      startedAt: st.startedAt,
      endedAt: request.endedAt,
      paper: p ? { title: p.ref.title } : null,
      problem: request.problem,
      journal,
      board,
      analysis,
      passages,
      cards: [...st.cards],
    };
    try {
      await saveReport(report);
    } catch {
      flash("This device is out of room, so the report wasn't kept. Download it now.");
    }
    setReporting(report);
    setReports((list) => (list ? [report, ...list] : list));
  };

  const openReport = (r: SessionReport) => {
    const url = URL.createObjectURL(new Blob([reportHtml(r)], { type: "text/html" }));
    window.open(url, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };
  const downloadReport = (r: SessionReport) => {
    const url = URL.createObjectURL(new Blob([reportHtml(r)], { type: "text/html" }));
    const a = document.createElement("a");
    a.href = url;
    const slug = reportTitle(r).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 50) || "session";
    a.download = `${slug}-${new Date(r.startedAt).toISOString().slice(0, 10)}.html`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };
  const showReports = async () => {
    if (reports) return setReports(null);
    setReports(await loadReports());
  };

  // Voice off in the middle of a turn: the rest of it plays on in silence.
  const silenceShow = () => {
    quietAside();
    const s = show.current;
    if (!s) return;
    for (const a of s.acts) {
      if (!a.clip) continue;
      a.clip.stop();
      a.clip = null;
      if (a === s.playing) {
        if (!a.started) {
          a.voiceDone = false;
          playNextSilently(s, a);
        } else {
          a.voiceDone = true;
          endSaid(a);
          after(s, a);
        }
      } else a.voiceDone = false;
    }
    // phrases waiting for the line said while thinking go on without it
    if (!s.playing && !s.breathing) playNext(s);
  };
  // The phrase now playing loses its voice before it was heard: time it by its words instead.
  const playNextSilently = (s: Show, a: Act) => {
    s.next = s.acts.indexOf(a);
    s.playing = null;
    playNext(s);
  };

  // Stop talking now (a new page, a new card) and go back to listening.
  const hush = () => {
    stopShow();
    stopSpeaking();
    if (ear.current === liveEar.current && liveEar.current?.active) liveEar.current.hush();
    quietAside();
    inFlight.current?.abort.abort();
    inFlight.current = null;
    setTutorState("idle");
    stateRef.current.tutorState = "idle";
    ear.current?.resume();
  };

  // Back to listening and watching after a turn.
  const settle = () => {
    // never listen while still saying the line said while thinking; it settles when done
    if (aside.current?.speaking) return;
    setTutorState("idle");
    stateRef.current.tutorState = "idle";
    ear.current?.resume();
    if (changedSinceTutor.current) schedulePause();
  };

  // What a turn teaches us about the student: mastery evidence, a new review
  // card after a fixed mistake, or the result of a review attempt.
  const remember = (turn: TurnEnd) => {
    const at = new Date();
    if (stateRef.current.mode === "study") {
      if (turn.skill?.concept && (turn.skill.evidence === "slip" || turn.skill.evidence === "solved")) {
        const c = (stats.current.concepts[turn.skill.concept.toLowerCase()] ??= { slips: 0, solved: 0 });
        if (turn.skill.evidence === "slip") c.slips = 1;
        else c.solved++;
      }
      if (turn.skill?.concept) {
        updateMemory((m) => ({ ...m, skills: recordEvidence(m.skills, turn.skill.concept, turn.skill.evidence, sessionId.current, at) }));
      }
      const c = turn.card;
      if (c?.prompt && shouldAddMistakeCard(memoryRef.current.cards, c.concept, sessionId.current, at)) {
        const card = newCard(
          { concept: c.concept, source: "mistake", prompt: c.prompt, takeaway: c.takeaway, sessionId: sessionId.current },
          at,
          crypto.randomUUID(),
        );
        updateMemory((m) => ({ ...m, cards: [...m.cards, card] }));
        logEvent(account, "card_created", { source: "mistake", concept: card.concept, card_id: card.id }, sessionId.current);
        stats.current.cards.push(card.concept);
        flash(`Saved a review card on ${card.concept}`);
      }
    } else if (turn.review_result) {
      const grade = OUTCOME_RATING[turn.review_result];
      setRun((r) => (r ? { ...r, suggested: grade, revealed: true } : r));
    }
  };

  const flash = (text: string) => {
    setToast(text);
    setTimeout(() => setToast((t) => (t === text ? null : t)), 3500);
  };

  // ---------- review ----------
  const freshPage = () => {
    strokes.current = [];
    tutorInk.current = [];
    guestInk.current.clear();
    setImages([]);
    setPaper(null);
    sims.current = [];
    setModels([]);
    simRuns.current.clear();
    paths.current.clear();
    tutorPaths.current.clear();
    undoStack.current = [];
    sessionId.current = crypto.randomUUID();
    restartRecording();
    stats.current = newStats();
    changedSinceTutor.current = false;
    if (pauseTimer.current) clearTimeout(pauseTimer.current);
    dirty.current = true;
  };

  const startReview = () => {
    const ids = dueCards(memoryRef.current.cards, new Date())
      .slice(0, 20)
      .map((c) => c.id);
    if (!ids.length) return;
    save();
    hush();
    setPanelOpen(false);
    stateRef.current.mode = "review";
    setMode("review");
    freshPage();
    const first = memoryRef.current.cards.find((c) => c.id === ids[0])!;
    setProblem(first.prompt);
    setRun({ ids, index: 0, suggested: null, revealed: false, done: 0 });
    logEvent(account, "review_started", { due: ids.length }, null);
    setTool("pen");
    setCaption(`From memory: ${first.prompt}`);
  };

  const nextCard = (grade: Grade | null) => {
    if (!run) return;
    const id = run.ids[run.index];
    const card = memoryRef.current.cards.find((c) => c.id === id);
    if (grade != null) {
      updateMemory((m) => ({ ...m, cards: m.cards.map((c) => (c.id === id ? gradeCard(c, grade, new Date()) : c)) }));
    }
    logEvent(
      account,
      "review_graded",
      {
        card_id: id,
        concept: card?.concept,
        source: card?.source,
        rating: grade,
        suggested: run.suggested,
        skipped: grade == null,
        prior_reviews: card?.reviews.length ?? 0,
      },
      sessionId.current,
    );
    hush();
    const index = run.index + 1;
    const done = run.done + (grade != null ? 1 : 0);
    if (index >= run.ids.length) {
      finishReview(done);
      return;
    }
    freshPage();
    const nextUp = memoryRef.current.cards.find((c) => c.id === run.ids[index]);
    setProblem(nextUp?.prompt ?? "");
    setRun({ ...run, index, suggested: null, revealed: false, done });
    setCaption(nextUp ? `Next one: ${nextUp.prompt}` : "");
  };

  const finishReview = (done: number) => {
    stateRef.current.mode = "study";
    setMode("study");
    setRun(null);
    restorePage();
    sessionId.current = crypto.randomUUID();
    restartRecording();
    stats.current = newStats();
    const upcoming = memoryRef.current.cards.map((c) => new Date(c.fsrs.due).getTime()).filter((d) => d > Date.now());
    const next = upcoming.length ? Math.min(...upcoming) : null;
    setCaption(
      done
        ? `Nice work: ${done} card${done === 1 ? "" : "s"} reviewed.${next ? ` The next one comes back ${whenText(next, new Date())}.` : ""}`
        : "Back to your page.",
    );
  };

  const importDeck = (notes: AnkiNote[], fileName: string) => {
    const at = new Date();
    const seen = new Set(memoryRef.current.cards.filter((c) => c.source === "anki").map((c) => `${c.deck}\u0000${c.prompt}`));
    const cards = notes
      .filter((n) => !seen.has(`${n.deck}\u0000${n.front}`))
      .map((n) =>
        newCard(
          {
            concept: n.tags.find((t) => !/^(leech|marked)$/i.test(t))?.replace(/[_-]+/g, " ") ?? n.deck.split("::").pop() ?? fileName,
            source: "anki",
            prompt: n.front,
            answerText: n.back || null,
            takeaway: n.back || null,
            deck: n.deck,
          },
          at,
          crypto.randomUUID(),
        ),
      );
    if (cards.length) updateMemory((m) => ({ ...m, cards: [...m.cards, ...cards] }));
    logEvent(account, "deck_imported", { notes: notes.length, added: cards.length }, null);
    return cards.length;
  };

  const saveKept = () => {
    if (!keepDraft) return;
    const card = newCard(
      {
        concept: keepDraft.concept || "my notes",
        source: "kept",
        prompt: keepDraft.prompt.trim() || "Write this out again from memory.",
        answerImage: keepDraft.image,
      },
      new Date(),
      crypto.randomUUID(),
    );
    updateMemory((m) => ({ ...m, cards: [...m.cards, card] }));
    logEvent(account, "card_created", { source: "kept", concept: card.concept, card_id: card.id }, sessionId.current);
    setKeepDraft(null);
    setTool("pen");
    flash("Kept as a review card. It comes back tomorrow-ish, then less often.");
  };

  // A simulation goes below everything on the page, at the left of the view.
  const placeSim = (spec: PageSim["spec"], lines: InkLine[]) => {
    const cam = camera.current;
    const boxes: Box[] = [
      ...lines.map((l) => l.box),
      ...tutorInk.current.map((t) => t.plan.box).filter((b): b is Box => b != null),
      ...sims.current,
    ];
    const below = boxes.length ? Math.max(...boxes.map((b) => b.y + b.h)) + 36 : cam.y + 90 / cam.z;
    const sim: PageSim = { id: crypto.randomUUID(), spec, x: cam.x + 90 / cam.z, y: below, w: SIM_W, h: SIM_H, ran: false };
    sims.current.push(sim);
    reveal(sim);
  };

  // ---------- 3D models ----------
  const setModels = (list: PageModel[]) => {
    for (const [id, live] of modelLive.current) if (!list.some((m) => m.id === id)) {
      live.built?.dispose();
      modelLive.current.delete(id);
    }
    models.current = list;
    if (list.length) ensureStage();
    dirty.current = true;
  };

  // Loads three.js and the model builders the first time a model is on the page.
  const ensureStage = () => {
    if (loadingStage.current) return loadingStage.current;
    loadingStage.current = import("@/lib/model3d-render");
    loadingStage.current
      .then((mod) => {
        try {
          modelStage.current = new mod.ModelStage();
        } catch {
          flash("This browser can't show 3D models (WebGL is off).");
        }
        dirty.current = true;
      })
      .catch(() => flash("The 3D viewer couldn't load."));
    return loadingStage.current;
  };

  const liveFor = (m: PageModel) => {
    let live = modelLive.current.get(m.id);
    if (!live) {
      live = { built: null, canvas: document.createElement("canvas"), t: 0, explode: 0, stale: true, labels: [], buttons: [], raw: [] };
      modelLive.current.set(m.id, live);
    }
    return live;
  };

  // Brings each model's frame up to date: builds it on first sight, moves its
  // clock if it is playing, turns it slowly when left alone, eases the
  // exploded view in and out, and redraws only what changed.
  const stepModels = (now: number, dt: number, view: Box): boolean => {
    let moving = false;
    const stage = modelStage.current;
    for (const m of models.current) {
      if (m.shownAt != null && m.shownAt > now) continue;
      const live = liveFor(m);
      const onScreen = m.x < view.x + view.w && m.x + m.w > view.x && m.y < view.y + view.h && m.y + m.h > view.y;
      if (!stage || !loadingStage.current) continue;
      if (!live.built) {
        loadingStage.current.then((mod) => {
          if (live.built || !models.current.includes(m)) return;
          try {
            live.built = mod.buildModel(m.spec);
            if (!live.built.views.some((v) => v.id === m.state.view)) m.state.view = live.built.views[0]?.id ?? "whole";
            live.built.apply(m.state.view, m.state.focus);
          } catch {
            live.built = null;
          }
          live.stale = true;
          dirty.current = true;
        });
        continue;
      }
      if (!onScreen) continue;
      const b = live.built;
      const idle = now - m.state.touched > 20000 && !modelDrag.current;
      if (b.animated && m.state.playing) {
        live.t += dt;
        live.stale = true;
      }
      if (idle) {
        m.state.yaw += dt * 0.12;
        live.stale = true;
      }
      const target = m.state.view === "exploded" ? 1 : 0;
      if (Math.abs(live.explode - target) > 0.002) {
        live.explode += (target - live.explode) * Math.min(1, dt * 4);
        live.stale = true;
      } else live.explode = target;
      if (live.stale) {
        const v = modelView(m);
        live.raw = stage.draw(b, m.state, live.t, live.explode, live.canvas, v.w, v.h, Math.min(2, (window.devicePixelRatio || 1) * Math.max(0.6, camera.current.z)));
        live.stale = false;
      }
      if ((b.animated && m.state.playing) || idle || live.explode !== target) moving = true;
    }
    return moving;
  };

  const drawModels = (ctx: CanvasRenderingContext2D, now: number) => {
    for (const m of models.current) {
      if (m.shownAt != null && m.shownAt > now) continue;
      const live = liveFor(m);
      const b = live.built;
      live.buttons = modelButtons(ctx, m, b?.views ?? [], !!b?.animated);
      live.labels = placeLabels(ctx, m, live.raw.map((l) => ({ ...l, focused: l.id === m.state.focus })));
      drawModelFrame(ctx, m, b && live.canvas.width > 1 ? live.canvas : null, m.spec.title ?? "3D model", b?.readout ?? null, live.labels, live.buttons, camera.current.z);
    }
  };

  // Puts the model a phrase brings on the page, in space held by the turn's planner.
  const placeModel = (s: Show, spec: PageModel["spec"]): PageModel => {
    const spot = s.planner.reserve(MODEL_W, MODEL_H);
    const m: PageModel = {
      id: crypto.randomUUID(),
      spec,
      x: spot.x,
      y: spot.y,
      w: MODEL_W,
      h: MODEL_H,
      state: { yaw: 0.6, pitch: 0.38, zoom: 1, view: spec.kind === "preset" && /cell|earth/.test(spec.preset) ? "cutaway" : "whole", focus: null, playing: true, touched: 0 },
      shownAt: Infinity,
    };
    setModels([...models.current, m]);
    return m;
  };

  const setModelView = (m: PageModel, view: string | null, focus: string | null | undefined) => {
    const live = liveFor(m);
    if (view && live.built && !live.built.views.some((v) => v.id === view)) {
      // a view this model doesn't have: the nearest it does
      view = view === "slices" || view === "sweep" ? null : view === "cutaway" ? "xray" : null;
    }
    if (view) m.state.view = view;
    if (focus !== undefined) m.state.focus = focus && live.built ? (live.built.parts.some((p) => p.id === focus) ? focus : null) : (focus ?? null);
    live.built?.apply(m.state.view, m.state.focus);
    live.stale = true;
    dirty.current = true;
  };

  // A tap or drag on a model: buttons switch views, a label lights its part,
  // and dragging the view turns the model.
  const modelPointerDown = (e: React.PointerEvent, wx: number, wy: number): boolean => {
    for (const m of [...models.current].reverse()) {
      if (m.shownAt != null && m.shownAt > performance.now()) continue;
      const live = modelLive.current.get(m.id);
      const hit = hitModel(m, wx, wy, live?.buttons ?? [], live?.labels ?? []);
      if (!hit) continue;
      m.state.touched = performance.now();
      if (hit.kind === "button") {
        if (hit.id.startsWith("view:")) setModelView(m, hit.id.slice(5), undefined);
        else if (hit.id === "play") m.state.playing = !m.state.playing;
        else if (hit.id === "reset") {
          Object.assign(m.state, { yaw: 0.6, pitch: 0.38, zoom: 1, focus: null });
          setModelView(m, live?.built?.views[0]?.id ?? "whole", null);
        }
        if (live) live.stale = true;
        dirty.current = true;
        save();
      } else if (hit.kind === "label") {
        setModelView(m, null, m.state.focus === hit.id ? null : hit.id);
        save();
      } else if (hit.kind === "view") {
        modelDrag.current = { id: m.id, pointerId: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
        (e.target as Element).setPointerCapture?.(e.pointerId);
      }
      return true;
    }
    return false;
  };

  // A run finished: keep its results on the page and let the tutor see what happened.
  const finishSim = (sim: PageSim) => {
    sim.ran = true;
    dirty.current = true;
    save();
    logEvent(account, "sim_watched", { kind: sim.spec.kind, spec: sim.spec }, sessionId.current);
    askTutor("watched", null, simResult(sim.spec));
  };

  // A tap on a simulation's play button, in page coordinates.
  const simPlayAt = (wx: number, wy: number) =>
    sims.current.find((sim) => {
      const b = playButton(sim);
      return wx >= b.x - 6 && wx <= b.x + b.w + 6 && wy >= b.y - 6 && wy <= b.y + b.h + 6;
    });

  // If the tutor writes somewhere off screen, glide the page so it is visible.
  // With `fit`, it also zooms: out until the whole thing fits, or in when it would look small.
  const reveal = (b: Box, fit = false) => {
    const canvas = canvasRef.current;
    if (!canvas || performance.now() - steered.current < STEER_MS) return;
    const cam = camera.current;
    const top = 80, bottom = 180; // the toolbar and the caption panel
    if (fit) {
      const sw = canvas.clientWidth - 80, sh = canvas.clientHeight - top - bottom;
      const best = Math.max(0.3, Math.min(1.1, sw / Math.max(1, b.w), sh / Math.max(1, b.h)));
      // At a comfortable size already: slide just enough to bring it all in, without zooming.
      if (cam.z <= best && cam.z >= best * 0.6) {
        const left = cam.x + 40 / cam.z, right = cam.x + (canvas.clientWidth - 40) / cam.z;
        const upper = cam.y + top / cam.z, lower = cam.y + (canvas.clientHeight - bottom) / cam.z;
        const dx = b.x < left ? b.x - left : b.x + b.w > right ? b.x + b.w - right : 0;
        const dy = b.y < upper ? b.y - upper : b.y + b.h > lower ? b.y + b.h - lower : 0;
        if (dx || dy) {
          glide.current = { from: cam, to: { ...cam, x: cam.x + dx, y: cam.y + dy }, start: performance.now() };
          dirty.current = true;
        }
        return;
      }
      const z = best;
      const to = { z, x: b.x + b.w / 2 - canvas.clientWidth / 2 / z, y: b.y + b.h / 2 - (top + sh / 2) / z };
      glide.current = { from: cam, to, start: performance.now() };
      dirty.current = true;
      return;
    }
    const w = canvas.clientWidth / cam.z;
    const h = (canvas.clientHeight - 160) / cam.z;
    const dx = b.x + b.w > cam.x + w - 40 ? b.x + b.w - (cam.x + w - 40) : b.x < cam.x + 20 ? b.x - (cam.x + 20) : 0;
    const dy = b.y + b.h > cam.y + h ? b.y + b.h - (cam.y + h) : b.y < cam.y + 80 / cam.z ? b.y - (cam.y + 80 / cam.z) : 0;
    if (dx || dy) {
      glide.current = { from: cam, to: { ...cam, x: cam.x + dx, y: cam.y + dy }, start: performance.now() };
      dirty.current = true;
    }
  };

  // Look at the page shortly after the pen lifts, whether or not the mic is on.
  // While the tutor is talking or the student is mid-sentence it holds off;
  // the next turn sees the page anyway.
  const schedulePause = () => {
    if (pauseTimer.current) clearTimeout(pauseTimer.current);
    // In the "on request" study arm the tutor only answers when asked or spoken to.
    if (account?.condition === "on_request") return;
    // A human tutor is watching instead.
    if (hostRoom.current) return;
    const atOnce = manners.current.speakAtOnce;
    pauseTimer.current = setTimeout(() => {
      // The switch that breaks "a glance is not a turn" looks mid-stroke and mid-sentence too.
      if (!changedSinceTutor.current || (drawing.current && !atOnce)) return;
      if (stateRef.current.tutorState === "speaking" || (hearing.current && !atOnce)) return schedulePause();
      askTutor("pause");
    }, glanceDelay(manners.current, Boolean(paper.current)));
  };

  // ---------- input ----------
  const local = (e: { clientX: number; clientY: number }) => {
    const r = canvasRef.current!.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top] as const;
  };

  const eraseAt = (sx: number, sy: number) => {
    const [wx, wy] = screenToWorld(camera.current, sx, sy);
    const before = strokes.current.length;
    const reach = 12 / camera.current.z;
    const rubbed = [
      ...strokes.current.filter((s) => distanceToStroke(s, wx, wy) <= reach),
      ...[...guestInk.current.values()].filter((s) => distanceToStroke(s, wx, wy) <= reach),
    ].map((s) => s.id);
    strokes.current = strokes.current.filter((s) => distanceToStroke(s, wx, wy) > reach);
    for (const id of rubbed) guestInk.current.delete(id);
    const tutorRubbed = tutorInk.current.filter((t) => t.plan.strokes.some((st) => st.points.some(([x, y]) => Math.abs(x - wx) < reach && Math.abs(y - wy) < reach)));
    tutorInk.current = tutorInk.current.filter((t) => !tutorRubbed.includes(t));
    rec()?.erase("student", [...rubbed, ...tutorRubbed.map((t) => t.id)], "eraser");
    hostRoom.current?.erased([...rubbed, ...tutorRubbed.map((t) => t.id)]);
    // Rubbing out a simulation's dashed frame takes it off the page.
    const onEdge = (b: Box) =>
      wx > b.x - reach && wx < b.x + b.w + reach && wy > b.y - reach && wy < b.y + b.h + reach &&
      (Math.abs(wx - b.x) < reach || Math.abs(wx - b.x - b.w) < reach || Math.abs(wy - b.y) < reach || Math.abs(wy - b.y - b.h) < reach);
    sims.current = sims.current.filter((sim) => !onEdge(sim));
    if (strokes.current.length !== before) changedSinceTutor.current = true;
    dirty.current = true;
  };

  const onPointerDown = (e: React.PointerEvent) => {
    const canvas = canvasRef.current!;
    canvas.setPointerCapture(e.pointerId);
    const [sx, sy] = local(e);
    pointers.current.set(e.pointerId, { x: sx, y: sy, type: e.pointerType });
    if (e.pointerType === "pen") penSeen.current = true;
    glide.current = null;
    // The first touch of the page starts the conversation.
    if (!ear.current?.active && !micDeclined.current) startEar();

    const touches = [...pointers.current.values()].filter((p) => p.type === "touch");
    if (touches.length >= 2) {
      // A second finger turns a stroke-in-progress into a pinch.
      if (drawing.current) {
        strokes.current = strokes.current.filter((s) => s.id !== drawing.current!.stroke.id);
        rec()?.dropLive(drawing.current.stroke.id);
        hostRoom.current?.erased([drawing.current.stroke.id]);
        drawing.current = null;
      }
      pinch.current = pinchOf(touches);
      steer();
      return;
    }

    const pans =
      tool === "hand" ||
      spaceHeld.current ||
      e.button === 1 ||
      e.button === 2 ||
      (e.pointerType === "touch" && penSeen.current); // palm rejection once a pen is in use
    if (pans) {
      if (e.button === 1) e.preventDefault(); // no autoscroll on a middle-button drag
      steer();
      return;
    }

    {
      const [wx, wy] = screenToWorld(camera.current, sx, sy);
      if (tool !== "eraser" && tool !== "keep" && models.current.length && modelPointerDown(e, wx, wy)) return;
      const sim = simPlayAt(wx, wy);
      if (sim && !simRuns.current.has(sim.id)) {
        simRuns.current.set(sim.id, performance.now());
        dirty.current = true;
        return;
      }
    }

    if (tool === "keep") {
      lasso.current = [screenToWorld(camera.current, sx, sy)];
      return;
    }

    if (tool === "eraser" || e.button === 5) {
      undoStack.current.push([...strokes.current]);
      eraseAt(sx, sy);
      return;
    }

    undoStack.current.push([...strokes.current]);
    const [wx, wy] = screenToWorld(camera.current, sx, sy);
    const shape = SHAPE_TOOLS.includes(tool) ? tool : null;
    const stroke: Stroke = {
      id: crypto.randomUUID(),
      points: [[wx, wy, e.pointerType === "pen" && !shape ? e.pressure : 0.5]],
      color: tool === "highlighter" ? HIGHLIGHT : ink,
      size: tool === "highlighter" ? 20 : 4.2,
      createdAt: Date.now(),
      ...(tool === "highlighter" ? { kind: "highlight" as const } : shape ? { kind: "shape" as const, anchor: [wx, wy] as [number, number] } : {}),
    };
    strokes.current.push(stroke);
    rec()?.strokeBegin(stroke.id, e.nativeEvent.timeStamp || undefined);
    drawing.current = { stroke, pointerId: e.pointerId, simulate: e.pointerType !== "pen" };
    if (pauseTimer.current && !manners.current.speakAtOnce) clearTimeout(pauseTimer.current);
    dirty.current = true;
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const prev = pointers.current.get(e.pointerId);
    if (!prev) return;
    const [sx, sy] = local(e);
    pointers.current.set(e.pointerId, { ...prev, x: sx, y: sy });

    if (pinch.current) {
      const touches = [...pointers.current.values()].filter((p) => p.type === "touch");
      if (touches.length >= 2) {
        const next = pinchOf(touches);
        let cam = zoomAt(camera.current, next.cx, next.cy, next.dist / pinch.current.dist);
        cam = { ...cam, x: cam.x - (next.cx - pinch.current.cx) / cam.z, y: cam.y - (next.cy - pinch.current.cy) / cam.z };
        camera.current = cam;
        pinch.current = next;
        steer();
        dirty.current = true;
      }
      return;
    }

    const md = modelDrag.current;
    if (md && md.pointerId === e.pointerId) {
      const m = models.current.find((x) => x.id === md.id);
      if (m) {
        const dx = e.clientX - md.x, dy = e.clientY - md.y;
        md.x = e.clientX;
        md.y = e.clientY;
        md.moved = true;
        m.state.yaw -= dx * 0.01;
        m.state.pitch = Math.max(-1.3, Math.min(1.45, m.state.pitch + dy * 0.008));
        m.state.touched = performance.now();
        const live = modelLive.current.get(m.id);
        if (live) live.stale = true;
        dirty.current = true;
      }
      return;
    }

    if (lasso.current && tool === "keep") {
      lasso.current.push(screenToWorld(camera.current, sx, sy));
      dirty.current = true;
      return;
    }

    const d = drawing.current;
    if (d && d.pointerId === e.pointerId) {
      const events = e.nativeEvent.getCoalescedEvents?.() ?? [e.nativeEvent];
      const r = canvasRef.current!.getBoundingClientRect();
      if (d.stroke.kind === "shape" && d.stroke.anchor) {
        const last = events[events.length - 1];
        const [wx, wy] = screenToWorld(camera.current, last.clientX - r.left, last.clientY - r.top);
        d.stroke.points = shapePoints(tool, d.stroke.anchor, [wx, wy], e.shiftKey);
        hostRoom.current?.studentStroke(d.stroke, false);
        dirty.current = true;
        return;
      }
      const log = rec();
      for (const ev of events) {
        const [wx, wy] = screenToWorld(camera.current, ev.clientX - r.left, ev.clientY - r.top);
        d.stroke.points.push([wx, wy, ev.pointerType === "pen" ? ev.pressure : 0.5] as Point);
        log?.strokePoint(d.stroke.id, ev.timeStamp || undefined);
      }
      hostRoom.current?.studentStroke(d.stroke, false);
      if (holdTimer.current) clearTimeout(holdTimer.current);
      if (d.stroke.kind !== "highlight") {
        const held = d.stroke;
        holdTimer.current = setTimeout(() => {
          if (drawing.current?.stroke !== held) return;
          const snapped = snapShape(held.points, camera.current.z);
          if (snapped) {
            held.points = snapped;
            held.kind = "shape";
            paths.current.delete(held.id);
            dirty.current = true;
          }
        }, 650);
      }
      dirty.current = true;
      return;
    }

    if (tool === "eraser" && e.buttons) {
      eraseAt(sx, sy);
      return;
    }

    if (e.buttons) {
      camera.current = {
        ...camera.current,
        x: camera.current.x - (sx - prev.x) / camera.current.z,
        y: camera.current.y - (sy - prev.y) / camera.current.z,
      };
      steer();
      dirty.current = true;
    }
  };

  const onPointerUp = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    if (modelDrag.current?.pointerId === e.pointerId) {
      modelDrag.current = null;
      save();
      return;
    }
    if (pointers.current.size < 2) pinch.current = null;
    if (lasso.current) {
      const picked = strokesInLasso(strokes.current, lasso.current);
      lasso.current = null;
      dirty.current = true;
      if (picked.length) {
        setKeepDraft({ image: renderInkImage(picked, 640), prompt: "", concept: "" });
      } else {
        flash("Draw a loop around the writing you want to keep.");
      }
      return;
    }
    const d = drawing.current;
    if (holdTimer.current) clearTimeout(holdTimer.current);
    if (d && d.pointerId === e.pointerId) {
      drawing.current = null;
      if (d.stroke.kind === "shape" && d.stroke.anchor && d.stroke.points.length < 2) {
        // a tap with a shape tool draws nothing
        strokes.current = strokes.current.filter((s) => s !== d.stroke);
        rec()?.dropLive(d.stroke.id);
        dirty.current = true;
        return;
      }
      delete d.stroke.anchor;
      rec()?.strokeEnd("student", d.stroke, e.nativeEvent.timeStamp || undefined);
      hostRoom.current?.studentStroke(d.stroke, true);
      if (d.stroke.kind !== "shape" && d.stroke.kind !== "highlight" && gesture(d.stroke)) {
        dirty.current = true;
        return;
      }
      paths.current.delete(d.stroke.id); // rebuild with the finished tail
      changedSinceTutor.current = true;
      lastPenAt.current = Date.now();
      dirty.current = true;
      save();
      schedulePause();
    } else if (tool === "eraser") {
      save();
      schedulePause();
    }
  };

  // Pen gestures. A double tap points at that spot: the tutor answers about
  // it, right away or about what the student says next. A quick back-and-forth
  // scribble over ink erases it. Returns true when the stroke was a gesture.
  const gesture = (stroke: Stroke): boolean => {
    const pts = stroke.points;
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const w = Math.max(...xs) - Math.min(...xs), h = Math.max(...ys) - Math.min(...ys);
    const z = camera.current.z;
    const remove = (ids: string[]) => {
      strokes.current = strokes.current.filter((s) => !ids.includes(s.id));
      ids.forEach((id) => paths.current.delete(id));
    };

    if (w * z < 6 && h * z < 6 && Date.now() - stroke.createdAt < 300) {
      const prev = lastTap.current;
      const [x, y] = pts[0];
      if (prev && Date.now() - prev.at < 450 && Math.hypot(prev.x - x, prev.y - y) * z < 24) {
        lastTap.current = null;
        remove([stroke.id, prev.strokeId]);
        rec()?.erase("student", [stroke.id, prev.strokeId], "tap");
        hostRoom.current?.erased([stroke.id, prev.strokeId]);
        const log = rec();
        if (log) log.push({ t: log.now(), type: "point", x: Math.round(x), y: Math.round(y) });
        undoStack.current.splice(-2);
        save();
        focus.current = { world: [x, y], at: Date.now() };
        setTimeout(() => (dirty.current = true), FOCUS_MS + 50);
        // Give them a moment to start speaking; if they don't, the tap is the question.
        setTimeout(() => {
          if (focus.current && Date.now() - focus.current.at < 2000 && !hearing.current && !inFlight.current) askTutor("asked");
        }, 1400);
        return true;
      }
      lastTap.current = { x, y, at: Date.now(), strokeId: stroke.id };
      return false;
    }

    // Scribble: the pen reverses left-right many times in a short, wide-ish stroke.
    let flips = 0, dir = 0, anchor = pts[0][0];
    for (const [x] of pts) {
      const dx = x - anchor;
      if (Math.abs(dx) * z < 6) continue;
      const nd = Math.sign(dx);
      if (dir && nd !== dir) flips++;
      dir = nd;
      anchor = x;
    }
    if (flips >= 6 && w * z > 24) {
      // Ink counts as scribbled out when most of it lies under the scribble.
      const x0 = Math.min(...xs) - 8, x1 = Math.max(...xs) + 8, y0 = Math.min(...ys) - 8, y1 = Math.max(...ys) + 8;
      const near = (s: Stroke) =>
        s.id !== stroke.id && s.points.filter(([sx, sy]) => sx >= x0 && sx <= x1 && sy >= y0 && sy <= y1).length >= s.points.length * 0.5;
      const hit = strokes.current.filter(near).map((s) => s.id);
      if (hit.length) {
        remove([...hit, stroke.id]);
        rec()?.erase("student", [...hit, stroke.id], "scribble");
        hostRoom.current?.erased([...hit, stroke.id]);
        changedSinceTutor.current = true;
        save();
        schedulePause();
        return true;
      }
    }
    return false;
  };

  // The student takes the camera: any glide the tutor started stops where it is.
  const steer = () => {
    steered.current = performance.now();
    glide.current = null;
  };
  // Zooms about a point on screen (the middle of the page when none is given).
  const zoomBy = (factor: number, at?: [number, number]) => {
    const canvas = canvasRef.current;
    const [sx, sy] = at ?? [(canvas?.clientWidth ?? 0) / 2, (canvas?.clientHeight ?? 0) / 2];
    camera.current = zoomAt(camera.current, sx, sy, factor);
    steer();
    dirty.current = true;
  };

  // Everything on the page in view.
  const fitAll = () => {
    const boxes: Box[] = [
      ...strokes.current.map((st) => strokeBox(st)),
      ...tutorInk.current.flatMap((t) => (t.born !== Infinity && t.plan.box ? [t.plan.box] : [])),
      ...(paper.current?.pages ?? []),
      ...images.current,
    ];
    const all = boxes.reduce<Box | null>((u, b) => (u ? unionBox(u, b) : b), null);
    if (!all) return zoomBy(1 / camera.current.z);
    steered.current = 0;
    reveal(all, true);
    steer();
  };

  // Mouse wheel zooms about the pointer; a touchpad scrolls the page with two
  // fingers and zooms with a pinch (which browsers send as a wheel with ctrl
  // held); ctrl or cmd with the wheel always zooms, shift scrolls sideways.
  // The listener isn't passive, so the browser itself never zooms or scrolls.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = canvas.getBoundingClientRect();
      const at: [number, number] = [e.clientX - r.left, e.clientY - r.top];
      const px = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? canvas.clientHeight : 1;
      const dx = e.deltaX * px, dy = e.deltaY * px;
      if (e.ctrlKey || e.metaKey) {
        // a pinch sends many small steps, a mouse notch one big one
        zoomBy(Math.exp(-Math.max(-60, Math.min(60, dy)) * (Math.abs(dy) < 50 ? 0.012 : 0.004)), at);
        return;
      }
      if (wheelIsMouse(e) && !e.shiftKey) {
        zoomBy(dy < 0 ? 1.15 : 1 / 1.15, at);
        return;
      }
      const [sxd, syd] = e.shiftKey && !dx ? [dy, 0] : [dx, dy];
      camera.current = { ...camera.current, x: camera.current.x + sxd / camera.current.z, y: camera.current.y + syd / camera.current.z };
      steer();
      dirty.current = true;
    };
    canvas.addEventListener("wheel", onWheel, { passive: false });
    // Safari's own pinch gestures, which would otherwise zoom the whole page
    const stop = (e: Event) => e.preventDefault();
    canvas.addEventListener("gesturestart", stop);
    canvas.addEventListener("gesturechange", stop);
    return () => {
      canvas.removeEventListener("wheel", onWheel);
      canvas.removeEventListener("gesturestart", stop);
      canvas.removeEventListener("gesturechange", stop);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const undo = useCallback(() => {
    const prev = undoStack.current.pop();
    if (!prev) return;
    const now = new Set(strokes.current.map((x) => x.id));
    const then = new Set(prev.map((x) => x.id));
    const removed = [...now].filter((id) => !then.has(id));
    const back = prev.filter((x) => !now.has(x.id));
    const log = rec();
    if (log) {
      log.erase("student", removed, "undo");
      if (back.length) log.push({ t: log.now(), type: "restore", who: "student", ids: back.map((x) => x.id) });
    }
    hostRoom.current?.erased(removed);
    for (const b of back) hostRoom.current?.studentStroke(b, true);
    strokes.current = prev;
    changedSinceTutor.current = true;
    dirty.current = true;
    save();
  }, [save]);

  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement).tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (e.code === "Space") {
        // held space pans with the mouse; it never presses a focused button or scrolls
        e.preventDefault();
        if (!spaceHeld.current) {
          spaceHeld.current = true;
          canvasRef.current?.classList.add("panning");
        }
        return;
      }
      if (e.ctrlKey || e.metaKey) {
        // the page zooms, not the browser
        if (e.key === "=" || e.key === "+") {
          e.preventDefault();
          return zoomBy(1.25);
        }
        if (e.key === "-") {
          e.preventDefault();
          return zoomBy(1 / 1.25);
        }
        if (e.key === "0") {
          e.preventDefault();
          return zoomBy(1 / camera.current.z);
        }
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "z") {
        e.preventDefault();
        undo();
      }
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      const picked = PALETTE.find((t) => t.key === e.key);
      if (picked && (picked.tool !== "keep" || stateRef.current.mode === "study") && !e.metaKey && !e.ctrlKey) setTool(picked.tool);
      if (e.key === "k" && stateRef.current.mode === "study") setTool("keep");
    };
    const up = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        spaceHeld.current = false;
        canvasRef.current?.classList.remove("panning");
      }
    };
    window.addEventListener("keydown", down);
    window.addEventListener("keyup", up);
    return () => {
      window.removeEventListener("keydown", down);
      window.removeEventListener("keyup", up);
    };
  }, [undo]);

  const clearPage = () => {
    if (!strokes.current.length && !tutorInk.current.length && !images.current.length && !sims.current.length) return;
    if (!confirm("Clear the whole page?")) return;
    hush();
    undoStack.current.push([...strokes.current]);
    strokes.current = [];
    tutorInk.current = [];
    guestInk.current.clear();
    setImages([]);
    paths.current.clear();
    tutorPaths.current.clear();
    sessionId.current = crypto.randomUUID();
    restartRecording();
    sims.current = [];
    setModels([]);
    simRuns.current.clear();
    stats.current = newStats();
    dirty.current = true;
    save();
  };

  const newProblem = () => {
    hush();
    strokes.current = [];
    tutorInk.current = [];
    guestInk.current.clear();
    setImages([]);
    setPaper(null);
    sims.current = [];
    setModels([]);
    simRuns.current.clear();
    paths.current.clear();
    tutorPaths.current.clear();
    undoStack.current = [];
    sessionId.current = crypto.randomUUID();
    restartRecording();
    stats.current = newStats();
    setProblem("");
    setCaption("Fresh page. What are we working on next?");
    dirty.current = true;
    save();
  };

  // A photo, screenshot or PDF of a worksheet goes under the ink, starting
  // where the student is looking, pages stacked downward.
  const addPhoto = async (file: File) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    setImporting(true);
    setError(null);
    try {
      const pictures = await picturesFrom(file);
      const cam = camera.current;
      const viewW = canvas.clientWidth / cam.z;
      const width = Math.min(900, Math.max(320, viewW * 0.6));
      const x = cam.x + 90 / cam.z;
      let y = cam.y + 90 / cam.z;
      const added: PageImage[] = [];
      for (const p of pictures) {
        const h = (width * p.h) / p.w;
        added.push({ id: crypto.randomUUID(), src: p.src, x, y, w: width, h });
        y += h + 24;
      }
      setImages([...images.current, ...added]);
      save();
      logEvent(account, "photo_added", { pages: added.length, pdf: file.type === "application/pdf" }, sessionId.current);
      setCaption(
        added.length > 1
          ? `Got all ${added.length} pages. Write right on them, and tell me which problem you're on.`
          : "Got it. Write right on it, and tell me which problem you're on.",
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "That file couldn't be opened.");
    } finally {
      setImporting(false);
    }
  };

  const removePhotos = () => {
    if (!images.current.length || !confirm("Take the photo off the page? Your writing stays.")) return;
    setImages([]);
    save();
  };

  // Study a paper: its pages go down the left, the workspace is to the right,
  // and the tutor opens with the big picture.
  // What the Read dialog was given: a file (a PDF, or a .txt), or pasted text.
  const studyPaper = async (source: { file: File; kind: DocKind | "auto" } | { title: string; text: string; kind: DocKind | "auto" }) => {
    const busyPage = strokes.current.length || tutorInk.current.length || images.current.length || paper.current;
    if (busyPage && !confirm("Start a fresh page for this reading? Your current page will be cleared.")) return;
    setError(null);
    setReading(null);
    setOpening("Opening…");
    try {
      let data: Paper;
      if ("text" in source) data = await typesetText(source.title, source.text, source.kind === "paper" ? "prose" : source.kind);
      else if (/\.pdf$/i.test(source.file.name) || source.file.type === "application/pdf") {
        data = await openPaper(source.file, (done, total) => setOpening(`Reading page ${Math.min(done + 1, total)} of ${total}…`));
        data.kind = source.kind === "auto" ? "paper" : source.kind;
      } else {
        const text = await source.file.text();
        data = await typesetText(source.file.name.replace(/\.(txt|md|text)$/i, ""), text, source.kind === "auto" || source.kind === "paper" ? "auto" : source.kind);
      }
      if (!data.pages.some((p) => p.sentences.length))
        throw new Error("That file has no text I can read (a PDF may be a scan). Try a PDF with selectable text, or paste the text.");
      await savePaper(data).catch(() => flash("This paper is too big to keep on this device; it'll need reopening next time."));
      if (paper.current) deletePaper(paper.current.ref.id);
      hush();
      strokes.current = [];
      tutorInk.current = [];
      guestInk.current.clear();
      paths.current.clear();
      tutorPaths.current.clear();
      undoStack.current = [];
      sims.current = [];
      setModels([]);
    setModels([]);
      simRuns.current.clear();
      setImages([]);
      sessionId.current = crypto.randomUUID();
      restartRecording();
      stats.current = newStats();
      setPaper(layoutPaper(data, { id: data.id, title: data.title, x: 0, y: 0, w: PAPER_W }));
      setProblem(data.title);
      stateRef.current.problem = data.title;
      const c = canvasRef.current;
      const z = c ? Math.min(1, Math.max(0.45, c.clientWidth / (PAPER_W + 70 + 620 + 60))) : 1;
      camera.current = { x: -30 / z, y: -70 / z, z };
      dirty.current = true;
      save();
      logEvent(account, "paper_opened", { pages: data.pages.length, page_count: data.pageCount, sentences: data.pages.reduce((n, p) => n + p.sentences.length, 0) }, sessionId.current);
      setCaption(isLiterature(data.kind) ? `"${data.title}". Let me open it…` : `Got "${data.title}". Give me a second to read it…`);
      // The tutor's first look should see the pages, not blank paper.
      await Promise.all(
        (paper.current?.pages ?? []).slice(0, 2).map((img) => {
          pictureFor(img);
          return imageEls.current.get(img.id)?.decode().catch(() => undefined);
        }),
      );
      askTutor("paper_opened");
    } catch (e) {
      setError(e instanceof Error ? e.message : "That couldn't be opened.");
    } finally {
      setOpening(null);
    }
  };

  const closePaper = () => {
    if (!paper.current || !confirm("Close this reading? Your notes and the tutor's drawings stay on the page.")) return;
    deletePaper(paper.current.ref.id);
    setPaper(null);
    save();
  };

  // The live call is used when this server has it and nothing in the session
  // needs the classic voice: a human tutor in the room, a study block, or a
  // manner switch (those study the classic voice's timing, so they keep it).
  const liveAllowed = () =>
    liveOk.current && liveWantedRef.current && !hostRoom.current && !blocksRef.current && !blockSurveyOpen.current && !Object.values(manners.current).some(Boolean);

  // Starts listening with the right ear.
  const startEar = () => {
    const want = liveAllowed() ? liveEar.current : classicEar.current;
    if (ear.current !== want && ear.current?.active) ear.current.stop();
    ear.current = want;
    if (!ear.current) return false;
    if (ear.current === classicEar.current && !speechInputSupported()) return false;
    ear.current.start();
    setMicOn(true);
    if (stateRef.current.tutorState === "speaking") ear.current.pause();
    return true;
  };

  // Something changed what the session allows (a room, a block, a switch): move to the right ear.
  const recheckEar = () => {
    const want = liveAllowed() ? liveEar.current : classicEar.current;
    if (ear.current === want) return;
    const wasOn = Boolean(ear.current?.active);
    ear.current?.stop();
    ear.current = want;
    if (wasOn) startEar();
  };

  const toggleMic = () => {
    if (ear.current?.active) {
      ear.current.stop();
      micDeclined.current = true;
      setMicOn(false);
      return;
    }
    micDeclined.current = false;
    setError(null);
    startEar();
  };

  const chooseLive = (on: boolean) => {
    liveWantedRef.current = on;
    setLiveWanted(on);
    try {
      localStorage.setItem("coink:voice", on ? "live" : "classic");
    } catch {
      // only a preference
    }
    recheckEar();
  };

  // Tapping the tutor while it talks cuts it short, like raising a hand.
  const interrupt = () => {
    if (stateRef.current.tutorState !== "speaking") return;
    const log = rec();
    const sh = show.current;
    if (log) log.push({ t: log.now(), type: "interrupt", by: "tap", turn: sh?.turn ?? null, beat: sh?.playing ? sh.acts.indexOf(sh.playing) + 1 : null, during: "speaking" });
    inFlight.current?.abort.abort();
    inFlight.current = null;
    stopShow();
    stopSpeaking();
    settle();
  };

  // ---------- study tools ----------
  const setMannersNow = (m: Manners) => {
    manners.current = m;
    setMannersShown(m);
    recheckEar();
    try {
      sessionStorage.setItem("coink:break", Object.entries(m).filter(([, v]) => v).map(([k]) => k).join(","));
    } catch {
      // only a convenience
    }
    // the switches belong to a session: changing them starts a new recording
    if (rec()?.events.length) {
      sessionId.current = crypto.randomUUID();
      restartRecording();
    } else if (rec()) rec()!.manners = m;
  };

  const setVoice = async (on: boolean) => {
    recordVoiceRef.current = on;
    setRecordVoice(on);
    if (hostRoom.current) return; // the room records with the call's microphone
    try {
      if (on) await recorder.current.startVoice();
      else await recorder.current.stopVoice();
    } catch (e) {
      recordVoiceRef.current = false;
      setRecordVoice(false);
      setError(e instanceof Error ? e.message : "The microphone could not be recorded.");
    }
  };

  const downloadRecording = async () => {
    await recorder.current.save(true);
    const id = rec()?.id ?? recInfo?.id;
    const stored = id ? await loadRecording(id) : undefined;
    if (!stored) return flash("Nothing recorded yet.");
    const stem = fileStem(stored.file);
    downloadBlob(new Blob([JSON.stringify(stored.file)], { type: "application/json" }), `${stem}.coink.json`);
    for (const a of stored.audio ?? []) downloadBlob(a.blob, `${stem}-${a.who}.${audioExt(a.mime)}`);
  };

  const openRoom = async () => {
    if (hostRoom.current) return;
    hush();
    const code = roomCode();
    const link = `${location.origin}/tutor-pen?room=${code}`;
    // the human tutor's session is a session of its own
    sessionId.current = crypto.randomUUID();
    const r = new HostRoom({
      code,
      recorder: recorder.current,
      recordVoice: recordVoiceRef.current,
      guestInk: guestInk.current,
      sessionId: () => sessionId.current,
      page: () => ({
        strokes: strokes.current.map(plainStroke),
        tutor: tutorInk.current
          .filter((t) => t.born !== Infinity)
          .flatMap((t) => t.plan.strokes.map((st, i) => ({ id: `${t.id}:${i}`, color: TUTOR_INK, size: st.w ?? 3.6, points: st.points.map(([x, y]) => [x, y, 0.5] as [number, number, number]) }))),
        guest: [...guestInk.current.values()].map(plainStroke),
        problem: stateRef.current.problem,
      }),
      onInk: (id) => {
        if (id) paths.current.delete(id);
        dirty.current = true;
      },
      onState: (st) =>
        setRoom((cur) => {
          if (cur && st.guest && st.guest !== cur.guest) setCaption(`${st.guest} is here. Write and talk as you normally would.`);
          return cur ? { ...cur, ...st } : cur;
        }),
      onSaid: (text) => setCaption(text),
    });
    hostRoom.current = r;
    recheckEar();
    await recorder.current.stopVoice();
    await startRecording();
    setRoom({ code, link, status: "connecting", guest: null, call: null, offsetMs: null });
    setCaption("A tutor is joining from another device. Write as you normally would.");
    await r.open();
  };

  const closeRoom = async () => {
    const r = hostRoom.current;
    if (!r) return;
    await r.close();
    hostRoom.current = null;
    recheckEar();
    setRoom(null);
    save();
    sessionId.current = crypto.randomUUID();
    restartRecording();
    setCaption("The tutor session has ended and is saved.");
  };

  // ---------- a solo session in blocks ----------
  const mannersFor = (kind: BlockKind): Manners => (kind === "standard" ? KEPT : { ...KEPT, [kind]: true });
  const runBlock = (b: BlockRun) => {
    blocksRef.current = b;
    setBlocks(b);
    manners.current = mannersFor(b.order[b.index]);
    setMannersShown(manners.current);
    recheckEar();
    newProblem(); // a fresh page and a new recording, with this block's manners
    setCaption(`Part ${b.index + 1} of ${b.order.length}. Write your problem anywhere on the page.`);
  };
  const startBlocks = (order: BlockKind[], minutes: number) => {
    if (!order.length) return;
    setToolsOpen(false);
    runBlock({ order, minutes, index: 0, endsAt: Date.now() + minutes * 60_000 });
  };
  const endBlock = () => {
    const b = blocksRef.current;
    if (!b || blockSurveyOpen.current) return;
    hush();
    blockSurveyOpen.current = true;
    setToolsOpen(false);
    setBlockSurvey({ n: b.index + 1, of: b.order.length });
  };
  const submitBlock = async (r: { ratings: Record<string, number>; answers: Record<string, string> }) => {
    const b = blocksRef.current;
    const log = rec();
    if (log) log.push({ t: log.now(), type: "survey", ratings: r.ratings, answers: r.answers });
    if (b) logEvent(account, "block_survey", { block: b.index + 1, of: b.order.length, kind: b.order[b.index], ...r.ratings, ...r.answers, recording: log?.id ?? null }, sessionId.current);
    blockSurveyOpen.current = false;
    setBlockSurvey(null);
    if (!b) return;
    if (b.index + 1 < b.order.length) runBlock({ ...b, index: b.index + 1, endsAt: Date.now() + b.minutes * 60_000 });
    else stopBlocks("All parts are done. Thank you!");
  };
  const stopBlocks = (message = "Blocks stopped.") => {
    blocksRef.current = null;
    setBlocks(null);
    manners.current = KEPT;
    setMannersShown(KEPT);
    recheckEar();
    sessionId.current = crypto.randomUUID();
    restartRecording();
    setCaption(message);
  };
  useEffect(() => {
    if (!blocks) return;
    const id = setInterval(() => {
      if (blocksRef.current && Date.now() >= blocksRef.current.endsAt) endBlock();
    }, 1000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blocks]);

  const status =
    tutorState === "speaking"
      ? "Tap to interrupt"
      : tutorState === "thinking"
        ? inFlight.current?.trigger === "pause"
          ? "Looking"
          : "Thinking"
        : heard
          ? "Hearing you"
          : micOnState
            ? "Listening"
            : "";

  return (
    <div className="shell">
      <header className="bar">
        <span className="brand">CoInk</span>
        {mode === "review" && run && currentCard ? (
          <div className="card-now" aria-live="polite">
            <span className="card-meta">
              Card {run.index + 1} of {run.ids.length} · {currentCard.concept}
            </span>
            <p className="card-prompt">{currentCard.prompt}</p>
            {run.revealed && (currentCard.takeaway || currentCard.answerImage) && (
              <div className="card-answer">
                {currentCard.answerImage ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={currentCard.answerImage} alt="The writing you kept for this card" />
                ) : (
                  <p>{currentCard.takeaway}</p>
                )}
              </div>
            )}
          </div>
        ) : (
          <input
            className="problem"
            value={problem}
            placeholder="What are we working on? (optional)"
            onChange={(e) => setProblem(e.target.value)}
            onBlur={save}
          />
        )}
        <div className="tools" role="toolbar" aria-label="Drawing tools">
          <button onClick={undo}>Undo</button>
          <button onClick={clearPage}>Clear</button>
          {mode === "study" && (
            <>
              <button onClick={() => photoInput.current?.click()} disabled={importing} title="Put a photo, screenshot or PDF of a worksheet under your writing">
                {importing ? "Opening…" : "Add photo"}
              </button>
              {hasPhoto && <button onClick={removePhotos}>Remove photo</button>}
              {paperTitle ? (
                <button onClick={closePaper} title={paperTitle}>
                  Close reading
                </button>
              ) : (
                <button onClick={() => setReading({ title: "", text: "", kind: "auto" })} disabled={!!opening} title="Read a poem, a story, a play, a chapter or a research paper together">
                  {opening ?? "Read"}
                </button>
              )}
              <input
                ref={paperInput}
                type="file"
                accept="application/pdf,.pdf,text/plain,.txt,.md"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f) studyPaper({ file: f, kind: reading?.kind ?? "auto" });
                }}
              />
              <input
                ref={photoInput}
                type="file"
                accept="image/*,application/pdf"
                hidden
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f) addPhoto(f);
                }}
              />
            </>
          )}
          {mode === "study" && toolsAllowed && (
            <button className={toolsOpen ? "on" : ""} onClick={() => setToolsOpen((o) => !o)} aria-expanded={toolsOpen} title="Study session tools: recording, a human tutor, the tutor's manners">
              Session{room ? <span className="badge">tutor</span> : blocks ? <span className="badge">{blocks.index + 1}</span> : null}
            </button>
          )}
          {mode === "study" && (
            <button className={reports ? "on" : ""} onClick={showReports} aria-expanded={!!reports} title="Reports of your past sessions">
              Reports
            </button>
          )}
          {mode === "study" ? (
            <button className={panelOpen ? "on" : ""} onClick={() => setPanelOpen((o) => !o)} aria-expanded={panelOpen}>
              Review{due.length ? <span className="badge">{due.length}</span> : null}
            </button>
          ) : (
            <button onClick={() => finishReview(run?.done ?? 0)}>End review</button>
          )}
        </div>
        {account && <AccountMenu account={account} sessionId={sessionId} onSignOut={flushCloud} />}
      </header>

      {toolsOpen && mode === "study" && (
        <StudyToolsPanel
          manners={mannersShown}
          onManners={setMannersNow}
          recordVoice={recordVoice}
          onRecordVoice={(on) => void setVoice(on)}
          recording={recInfo}
          onSaveNow={() => void recorder.current.save(true)}
          onDownload={() => void downloadRecording()}
          room={room}
          onOpenRoom={() => void openRoom()}
          onCloseRoom={() => void closeRoom()}
          blocks={blocks}
          onStartBlocks={startBlocks}
          onEndBlock={endBlock}
          onStopBlocks={() => stopBlocks()}
          cloud={Boolean(account)}
          onClose={() => setToolsOpen(false)}
        />
      )}

      {blockSurvey && <BlockSurvey n={blockSurvey.n} of={blockSurvey.of} onSubmit={(r) => void submitBlock(r)} />}

      {panelOpen && mode === "study" && (
        <ReviewPanel
          memory={memory}
          due={due.length}
          storageFull={storageFull}
          onStart={startReview}
          onImport={importDeck}
          onClose={() => setPanelOpen(false)}
        />
      )}

      {keepDraft && (
        <form
          className="keep"
          onSubmit={(e) => {
            e.preventDefault();
            saveKept();
          }}
        >
          <h2>Keep as a review card</h2>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={keepDraft.image} alt="The writing you circled" />
          <label>
            What should I ask you later?
            <input
              autoFocus
              value={keepDraft.prompt}
              placeholder="e.g. Differentiate sin(x²)"
              onChange={(e) => setKeepDraft({ ...keepDraft, prompt: e.target.value })}
            />
          </label>
          <label>
            Topic
            <input
              value={keepDraft.concept}
              placeholder="e.g. chain rule"
              onChange={(e) => setKeepDraft({ ...keepDraft, concept: e.target.value })}
            />
          </label>
          <div className="keep-actions">
            <button type="button" onClick={() => setKeepDraft(null)}>
              Cancel
            </button>
            <button type="submit" className="primary">
              Keep card
            </button>
          </div>
        </form>
      )}

      {reports && (
        <div className="reports" role="dialog" aria-label="Session reports">
          <div className="reports-head">
            <h2>Session reports</h2>
            <button onClick={() => setReports(null)} aria-label="Close">
              Close
            </button>
          </div>
          <button className="primary" onClick={makeReport} disabled={reporting === "making"}>
            {reporting === "making" ? "Making a report…" : "Report on this session so far"}
          </button>
          {reports.length ? (
            <ul>
              {reports.map((r) => {
                const st = reportStats(r);
                return (
                  <li key={r.id}>
                    <div>
                      <strong>{reportTitle(r)}</strong>
                      <span>
                        {new Date(r.startedAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} · {st.minutes} min · {st.exchanges} turns
                      </span>
                    </div>
                    <div className="report-actions">
                      <button onClick={() => openReport(r)}>Open</button>
                      <button onClick={() => downloadReport(r)}>Download</button>
                      <button
                        onClick={async () => {
                          await deleteReport(r.id);
                          setReports((list) => list?.filter((x) => x.id !== r.id) ?? null);
                        }}
                        aria-label="Delete this report"
                      >
                        Delete
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="quiet">No reports yet. Press Finish at the end of a session and one is made for you.</p>
          )}
        </div>
      )}

      {reporting && !reports && (
        <div className="report-ready" role="status">
          {reporting === "making" ? (
            <span>Writing up this session…</span>
          ) : (
            <>
              <span>Your session report is ready.</span>
              <button className="primary" onClick={() => openReport(reporting)}>
                Open
              </button>
              <button onClick={() => downloadReport(reporting)}>Download</button>
              <button onClick={() => setReporting(null)} aria-label="Dismiss">
                ×
              </button>
            </>
          )}
        </div>
      )}

      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}

      {reading && (
        <div className="read-dialog" role="dialog" aria-modal="true" aria-label="Read something together">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (reading.text.trim()) studyPaper({ title: reading.title, text: reading.text, kind: reading.kind });
            }}
          >
            <h2>Read together</h2>
            <p className="quiet">Paste a poem, a passage or a chapter, or open a PDF or text file. We&apos;ll read it side by side and talk it through.</p>
            <label>
              Title (optional)
              <input value={reading.title} onChange={(e) => setReading({ ...reading, title: e.target.value })} placeholder="Ozymandias, Percy Bysshe Shelley" />
            </label>
            <label>
              What is it?
              <select value={reading.kind} onChange={(e) => setReading({ ...reading, kind: e.target.value as DocKind | "auto" })}>
                <option value="auto">Work it out for me</option>
                <option value="poem">A poem</option>
                <option value="prose">A story, novel, essay or article</option>
                <option value="play">A play or script</option>
                <option value="paper">A research paper (PDF)</option>
              </select>
            </label>
            <label>
              The text
              <textarea value={reading.text} onChange={(e) => setReading({ ...reading, text: e.target.value })} rows={9} placeholder={"I met a traveller from an antique land,\nWho said—\"Two vast and trunkless legs of stone\nStand in the desert. . . ."} />
            </label>
            <div className="read-actions">
              <button type="button" onClick={() => paperInput.current?.click()}>
                Open a file…
              </button>
              <span className="spacer" />
              <button type="button" onClick={() => setReading(null)}>
                Cancel
              </button>
              <button type="submit" className="primary" disabled={!reading.text.trim()}>
                Start reading
              </button>
            </div>
          </form>
        </div>
      )}

      <div className="palette" role="toolbar" aria-label="Drawing tools" aria-orientation="vertical">
        {PALETTE.filter((t) => mode === "study" || t.tool !== "keep").map((t) => (
          <button
            key={t.tool}
            className={tool === t.tool ? "on" : ""}
            onClick={() => setTool(t.tool)}
            aria-pressed={tool === t.tool}
            aria-label={t.label}
            title={`${t.label}${t.key ? ` (${t.key})` : ""}${t.hint ? `: ${t.hint}` : ""}`}
          >
            <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              {t.icon}
            </svg>
          </button>
        ))}
        <span className="palette-rule" />
        {INKS.map((c) => (
          <button
            key={c}
            className={`swatch${ink === c ? " on" : ""}`}
            style={{ ["--swatch" as string]: c }}
            onClick={() => {
              setInk(c);
              if (tool === "eraser" || tool === "hand" || tool === "keep" || tool === "highlighter") setTool("pen");
            }}
            aria-pressed={ink === c}
            aria-label={`Ink colour ${c}`}
          />
        ))}
      </div>

      <canvas
        ref={canvasRef}
        className={`page tool-${tool}`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onContextMenu={(e) => e.preventDefault()}
      />

      <div className="zoom" aria-label="Zoom">
        <button onClick={() => zoomBy(1 / 1.25)} aria-label="Zoom out" title="Zoom out (Ctrl −)">
          −
        </button>
        <button ref={zoomLabel} onClick={() => zoomBy(1 / camera.current.z)} title="Back to 100% (Ctrl 0)">
          100%
        </button>
        <button onClick={() => zoomBy(1.25)} aria-label="Zoom in" title="Zoom in (Ctrl +)">
          +
        </button>
        <button onClick={fitAll} title="Show everything on the page">
          Fit
        </button>
      </div>

      <footer className={mode === "review" ? "tutor reviewing" : "tutor"}>
        <button
          className={`presence ${tutorState}${heard ? " hearing" : micOnState ? " listening" : ""}`}
          onClick={interrupt}
          aria-label={tutorState === "speaking" ? "Stop talking" : "Tutor"}
          title={status}
        />
        <div className="caption-wrap">
          <p className="caption" aria-live="polite">
            {error ?? caption}
          </p>
          {status && <span className="status">{status}</span>}
        </div>
        {mode === "review" && run && (
          <div className="grades" role="group" aria-label="How well did you remember?">
            {run.revealed ? (
              <>
                <span className="grades-label">How did it go?</span>
                {GRADES.map((g) => (
                  <button key={g} className={run.suggested === g ? "on" : ""} onClick={() => nextCard(g)}>
                    {RATING_LABEL[g]}
                  </button>
                ))}
              </>
            ) : (
              <>
                <button onClick={() => askTutor("spoke", "I'm done with this card. Can you check it?")} disabled={tutorState === "thinking"}>
                  Check my answer
                </button>
                <button onClick={() => setRun({ ...run, revealed: true })}>Show answer</button>
                <button onClick={() => nextCard(null)}>Skip</button>
              </>
            )}
          </div>
        )}
        <div className="actions">
          {canListen && (
            <button className={micOnState ? "talk on" : "talk"} onClick={toggleMic} aria-pressed={micOnState}>
              {micOnState ? (liveOn ? "Live call" : "Mic on") : "Mic off"}
            </button>
          )}
          {liveOffered && (
            <button
              onClick={() => chooseLive(!liveWanted)}
              aria-pressed={liveWanted}
              title={liveWanted ? "Live voice: talk over each other, interrupt, small talk answered at once. Click for the classic voice." : "Classic voice: the tutor listens, then talks. Click for the live voice."}
            >
              {liveWanted ? "Voice: live" : "Voice: classic"}
            </button>
          )}
          <button onClick={() => askTutor("asked")} disabled={tutorState === "thinking"}>
            I&apos;m stuck
          </button>
          {mode === "study" && (
            <button onClick={() => askTutor("wrap_up")} disabled={tutorState === "thinking"} title="Wrap up with a recap">
              Finish
            </button>
          )}
          <button
            onClick={() => {
              const next = !stateRef.current.muted;
              // on a live call the voice only goes quiet: the words still pace the pen
              if (liveVoiceOn()) liveEar.current?.setMuted(next);
              else if (next) silenceShow();
              stateRef.current.muted = next;
              setMuted(next);
            }}
            aria-pressed={muted}
          >
            {muted ? "Voice off" : "Voice on"}
          </button>
        </div>
      </footer>
    </div>
  );
}

// A mouse wheel moves in notches: whole lines, or big round steps with
// nothing sideways. A touchpad sends small, often fractional, steps.
function wheelIsMouse(e: WheelEvent): boolean {
  if (e.deltaMode === 1) return true;
  return e.deltaX === 0 && Math.abs(e.deltaY) >= 50 && Number.isInteger(e.deltaY);
}

function pinchOf(touches: { x: number; y: number }[]) {
  const [a, b] = touches;
  return { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
}

function drawPaper(ctx: CanvasRenderingContext2D, cam: Camera, w: number, h: number) {
  ctx.fillStyle = "#fbfaf6";
  ctx.fillRect(0, 0, w, h);
  const step = 32 * cam.z;
  if (step < 8) return;
  ctx.fillStyle = "rgba(31, 42, 68, 0.13)";
  const ox = -((cam.x * cam.z) % step);
  const oy = -((cam.y * cam.z) % step);
  for (let x = ox; x < w; x += step) for (let y = oy; y < h; y += step) ctx.fillRect(x - 0.75, y - 0.75, 1.5, 1.5);
}

// Tutor strokes go through the same pen model as the student's ink, with
// pressure simulated from speed so lines swell and taper like real ink.
// A photo or PDF page under the ink, with a faint edge so it reads as paper.
function drawPicture(ctx: CanvasRenderingContext2D, img: PageImage, el: HTMLImageElement | null, z: number) {
  ctx.save();
  ctx.shadowColor = "rgba(15, 23, 42, 0.12)";
  ctx.shadowBlur = 8; // shadows ignore the transform
  ctx.fillStyle = "#fff";
  ctx.fillRect(img.x, img.y, img.w, img.h);
  ctx.restore();
  if (el) ctx.drawImage(el, img.x, img.y, img.w, img.h);
  ctx.strokeStyle = "rgba(15, 23, 42, 0.15)";
  ctx.lineWidth = 1 / z;
  ctx.strokeRect(img.x, img.y, img.w, img.h);
}

function drawTutorInk(ctx: CanvasRenderingContext2D, ink: TutorInk, now: number, cache: Map<string, Path2D>) {
  const t = ink.born === 0 ? Infinity : now - ink.born;
  if ((ink.marks?.length || ink.rules?.length) && t > 0) {
    // a highlighter pass over the passage, sweeping in as the voice starts
    ctx.save();
    const sweep = Math.min(1, t / 500);
    ctx.fillStyle = "rgba(250, 204, 21, 0.38)";
    for (const b of ink.marks ?? []) ctx.fillRect(b.x, b.y, b.w * sweep, b.h);
    ctx.fillStyle = TUTOR_INK;
    for (const b of ink.rules ?? []) ctx.fillRect(b.x, b.y, b.w * sweep, b.h);
    ctx.restore();
  }
  ctx.save();
  ctx.fillStyle = TUTOR_INK;
  ink.plan.strokes.forEach((s, i) => {
    const key = `${ink.id}:${i}`;
    let path = cache.get(key);
    if (!path) {
      const pts = strokeAt(s, t);
      if (!pts) return;
      const done = t >= s.end;
      // Short marks (a full stop, a dot) would taper away to nothing.
      let len = 0;
      for (let k = 1; k < s.points.length; k++) len += Math.hypot(s.points[k][0] - s.points[k - 1][0], s.points[k][1] - s.points[k - 1][1]);
      path = outlinePath(
        getStroke(pts, {
          size: s.w ?? 3.6,
          thinning: 0.55,
          smoothing: 0.6,
          streamline: 0.2,
          simulatePressure: true,
          start: { taper: Math.min(10, len * 0.25) },
          end: { taper: done ? Math.min(8, len * 0.2) : 0 },
          last: done,
        }),
      );
      if (done) cache.set(key, path);
      else {
        // the pen nib, while it is moving
        const [x, y] = pts[pts.length - 1];
        ctx.beginPath();
        ctx.arc(x, y, (s.w ?? 3.6) * 0.6, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.fill(path);
  });
  ctx.restore();
}

function outlinePath(outline: number[][]): Path2D {
  const p = new Path2D();
  if (!outline.length) return p;
  p.moveTo(outline[0][0], outline[0][1]);
  for (let i = 1; i < outline.length; i++) {
    const [x0, y0] = outline[i];
    const [x1, y1] = outline[(i + 1) % outline.length];
    p.quadraticCurveTo(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
  }
  p.closePath();
  return p;
}

// The tutor gets two pictures: the clean page to read, and the same page with
// line ids and numbered token boxes so it can point at an exact part.
// Tutor ink is left out of both so it never "reads" itself.
type LoadedPicture = { img: PageImage; el: CanvasImageSource };

function renderPageImages(strokes: Stroke[], lines: InkLine[], pictures: LoadedPicture[] = []): { pageImage: string; tokenImage: string } {
  if (!lines.length && !pictures.length) {
    const blank = document.createElement("canvas");
    blank.width = blank.height = 64;
    const ctx = blank.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, 64, 64);
    const url = blank.toDataURL("image/png");
    return { pageImage: url, tokenImage: url };
  }
  const boxes = [...lines.map((l) => l.box), ...pictures.map(({ img }) => ({ x: img.x, y: img.y, w: img.w, h: img.h }))];
  let box = boxes[0];
  for (const b of boxes) {
    const x = Math.min(box.x, b.x), y = Math.min(box.y, b.y);
    box = { x, y, w: Math.max(box.x + box.w, b.x + b.w) - x, h: Math.max(box.y + box.h, b.y + b.h) - y };
  }
  const margin = 60;
  const scale = Math.min(1.5, 1500 / (box.w + 2 * margin), 1500 / (box.h + 2 * margin));

  const draw = (labels: boolean) => {
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil((box.w + 2 * margin) * scale);
    canvas.height = Math.ceil((box.h + 2 * margin) * scale);
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(scale, 0, 0, scale, (margin - box.x) * scale, (margin - box.y) * scale);
    for (const { img, el } of pictures) ctx.drawImage(el, img.x, img.y, img.w, img.h);
    fillInk(ctx, strokes);
    if (labels) {
      const px = 1 / scale;
      ctx.font = `${13 * px}px sans-serif`;
      ctx.lineWidth = px;
      for (const l of lines) {
        ctx.fillStyle = "#6b7280";
        ctx.fillText(l.id, box.x - margin + 6 * px, l.box.y + l.box.h / 2 + 5 * px);
        for (const t of l.tokens) {
          ctx.strokeStyle = "rgba(37, 99, 235, 0.55)";
          ctx.strokeRect(t.box.x - 2 * px, t.box.y - 2 * px, t.box.w + 4 * px, t.box.h + 4 * px);
          ctx.fillStyle = "#2563eb";
          ctx.fillText(String(t.n), t.box.x, t.box.y - 4 * px);
        }
      }
    }
    // A photo makes a PNG huge; JPEG keeps the request small.
    return pictures.length ? canvas.toDataURL("image/jpeg", 0.85) : canvas.toDataURL("image/png");
  };
  return { pageImage: draw(false), tokenImage: draw(true) };
}

// Paper mode: a picture of what is on screen (paper, photos, both inks and
// highlights), since the tutor and student are talking about what they see.
function renderViewImage(
  view: Box,
  pictures: PageImage[],
  pictureFor: (img: PageImage) => CanvasImageSource | null,
  strokes: Stroke[],
  inks: TutorInk[],
  maxW = 1400,
): string {
  const scale = Math.min(2, maxW / view.w, (maxW * 1.6) / view.h);
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(view.w * scale);
  canvas.height = Math.ceil(view.h * scale);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(scale, 0, 0, scale, -view.x * scale, -view.y * scale);
  for (const img of pictures) {
    const el = pictureFor(img);
    if (el) ctx.drawImage(el, img.x, img.y, img.w, img.h);
  }
  ctx.fillStyle = "rgba(250, 204, 21, 0.38)";
  for (const t of inks) for (const b of t.marks ?? []) if (t.born !== Infinity) ctx.fillRect(b.x, b.y, b.w, b.h);
  ctx.fillStyle = TUTOR_INK;
  for (const t of inks) for (const b of t.rules ?? []) if (t.born !== Infinity) ctx.fillRect(b.x, b.y, b.w, b.h);
  fillInk(ctx, strokes);
  ctx.fillStyle = TUTOR_INK;
  for (const t of inks) {
    if (t.born === Infinity) continue;
    for (const st of t.plan.strokes) {
      const outline = getStroke(st.points, { size: st.w ?? 3.6, thinning: 0.55, smoothing: 0.6, streamline: 0.2, simulatePressure: true });
      if (outline.length) ctx.fill(outlinePath(outline));
    }
  }
  return canvas.toDataURL("image/jpeg", 0.82);
}

// A small picture of some of the student's ink, for a kept review card.
function renderInkImage(strokes: Stroke[], maxSize: number): string {
  let box = { x: Infinity, y: Infinity, w: 0, h: 0 };
  let x2 = -Infinity, y2 = -Infinity;
  for (const s of strokes)
    for (const [x, y] of s.points) {
      box.x = Math.min(box.x, x);
      box.y = Math.min(box.y, y);
      x2 = Math.max(x2, x);
      y2 = Math.max(y2, y);
    }
  const margin = 16;
  box = { x: box.x - margin, y: box.y - margin, w: x2 - box.x + 2 * margin, h: y2 - box.y + 2 * margin };
  const scale = Math.min(1.5, maxSize / box.w, maxSize / box.h);
  const canvas = document.createElement("canvas");
  canvas.width = Math.ceil(box.w * scale);
  canvas.height = Math.ceil(box.h * scale);
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.setTransform(scale, 0, 0, scale, -box.x * scale, -box.y * scale);
  fillInk(ctx, strokes);
  return canvas.toDataURL("image/png");
}

// The tutor's reply, one JSON value per line, as each line arrives.
async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const parse = (line: string) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      const v = line ? parse(line) : null;
      if (v) yield v;
    }
  }
  const last = buf.trim() ? parse(buf.trim()) : null;
  if (last) yield last;
}

// How a stroke's outline is drawn: a pen thins with speed; a highlighter and a
// ruled shape keep one width.
function inkStyle(s: Stroke) {
  return s.kind ? { thinning: 0, smoothing: 0.5, streamline: 0.3 } : { thinning: 0.6, smoothing: 0.55, streamline: 0.45 };
}

// The student's ink in a picture: highlighter first, then the writing, each in its colour.
function fillInk(ctx: CanvasRenderingContext2D, strokes: Stroke[]) {
  for (const pass of [true, false])
    for (const s of strokes) {
      if ((s.kind === "highlight") !== pass) continue;
      const outline = getStroke(s.points, { size: s.size, ...inkStyle(s) });
      if (!outline.length) continue;
      ctx.fillStyle = s.color || STUDENT_INK;
      ctx.fill(outlinePath(outline));
    }
}

// The points of a line, arrow, box or oval dragged from `a` to `b`. Shift keeps it square or level.
function shapePoints(tool: Tool, a: [number, number], b: [number, number], even: boolean): Point[] {
  let [x1, y1] = b;
  const [x0, y0] = a;
  if (even) {
    if (tool === "line" || tool === "arrow") {
      const ang = Math.round(Math.atan2(y1 - y0, x1 - x0) / (Math.PI / 4)) * (Math.PI / 4);
      const d = Math.hypot(x1 - x0, y1 - y0);
      [x1, y1] = [x0 + Math.cos(ang) * d, y0 + Math.sin(ang) * d];
    } else {
      const d = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
      [x1, y1] = [x0 + Math.sign(x1 - x0 || 1) * d, y0 + Math.sign(y1 - y0 || 1) * d];
    }
  }
  const p = (x: number, y: number): Point => [x, y, 0.5];
  const seg = (ax: number, ay: number, bx: number, by: number): Point[] => {
    const n = Math.max(2, Math.ceil(Math.hypot(bx - ax, by - ay) / 6));
    return Array.from({ length: n + 1 }, (_, i) => p(ax + ((bx - ax) * i) / n, ay + ((by - ay) * i) / n));
  };
  if (Math.hypot(x1 - x0, y1 - y0) < 3) return [p(x0, y0)];
  if (tool === "line") return seg(x0, y0, x1, y1);
  if (tool === "arrow") {
    const ang = Math.atan2(y1 - y0, x1 - x0);
    const wing = Math.min(22, Math.hypot(x1 - x0, y1 - y0) * 0.35);
    const w1: [number, number] = [x1 - wing * Math.cos(ang - 0.45), y1 - wing * Math.sin(ang - 0.45)];
    const w2: [number, number] = [x1 - wing * Math.cos(ang + 0.45), y1 - wing * Math.sin(ang + 0.45)];
    return [...seg(x0, y0, x1, y1), ...seg(x1, y1, ...w1).slice(1), ...seg(...w1, x1, y1).slice(1), ...seg(x1, y1, ...w2).slice(1)];
  }
  if (tool === "rect") return [...seg(x0, y0, x1, y0), ...seg(x1, y0, x1, y1).slice(1), ...seg(x1, y1, x0, y1).slice(1), ...seg(x0, y1, x0, y0).slice(1)];
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rx = Math.abs(x1 - x0) / 2, ry = Math.abs(y1 - y0) / 2;
  return Array.from({ length: 73 }, (_, i) => p(cx + Math.cos((i / 72) * Math.PI * 2) * rx, cy + Math.sin((i / 72) * Math.PI * 2) * ry));
}

// A stroke the student held still at the end of: a near-straight one becomes a
// line, a closed one an oval or a box. Null when it is neither.
function snapShape(points: Point[], z: number): Point[] | null {
  if (points.length < 8) return null;
  const xs = points.map((q) => q[0]), ys = points.map((q) => q[1]);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const w = maxX - minX, h = maxY - minY;
  if (Math.max(w, h) * z < 40) return null;
  const [ax, ay] = points[0], [bx, by] = points[points.length - 1];
  const len = Math.hypot(bx - ax, by - ay);
  let path = 0;
  for (let i = 1; i < points.length; i++) path += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]);
  if (len > path * 0.92) return shapePoints("line", [ax, ay], [bx, by], false);
  if (len > Math.max(w, h) * 0.25) return null;
  // closed: an oval if the points keep an even distance from the middle, else a box
  const cx = minX + w / 2, cy = minY + h / 2;
  const off = points.reduce((acc, [x, y]) => acc + Math.abs(Math.hypot((x - cx) / (w / 2 || 1), (y - cy) / (h / 2 || 1)) - 1), 0) / points.length;
  return shapePoints(off < 0.12 ? "ellipse" : "rect", [minX, minY], [maxX, maxY], false);
}
