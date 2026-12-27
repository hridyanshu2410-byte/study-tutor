import { adminClient, createClient } from "@/lib/supabase/server";
import { researchMode } from "@/lib/supabase/env";
import { conditionOf } from "@/lib/study";
import { liveInstructions } from "@/lib/live-turns";

// The live voice (lib/live-voice.ts). The browser sends a WebRTC offer and
// gets the answer back; the API key never leaves the server. GPT-Live is
// billed by the minute while the call is open (about $0.05 a minute in
// December 2026), plus the board tutor's own calls.
//
// OPENAI_LIVE_MODEL (default gpt-live-1.1), OPENAI_LIVE_VOICE (default marin).
// COINK_LIVE=off turns live voice off; the classic ear and voice are used.

const enabled = () => Boolean(process.env.OPENAI_API_KEY) && process.env.COINK_LIVE !== "off";

export async function GET() {
  return Response.json({ available: enabled() }, { headers: { "cache-control": "no-store" } });
}

export async function POST(req: Request) {
  if (!enabled()) return Response.json({ error: "Live voice is off on this server." }, { status: 404 });
  let onRequest = false;
  if (researchMode) {
    const {
      data: { user },
    } = await (await createClient()).auth.getUser();
    if (!user) return Response.json({ error: "Please sign in again." }, { status: 401 });
    const { data: profile } = await adminClient().from("profiles").select("condition").eq("id", user.id).maybeSingle();
    onRequest = conditionOf(profile?.condition) === "on_request";
  }
  const origin = req.headers.get("origin");
  const host = req.headers.get("host");
  if (origin && host && new URL(origin).host !== host) return Response.json({ error: "Use CoInk to start a call." }, { status: 403 });

  const { sdp } = (await req.json().catch(() => ({}))) as { sdp?: unknown };
  if (typeof sdp !== "string" || !sdp.startsWith("v=0") || sdp.length > 90_000) {
    return Response.json({ error: "That wasn't a valid call offer." }, { status: 400 });
  }
  const base = (process.env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "");
  const upstream = await fetch(`${base}/live/sessions`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      session: {
        model: process.env.OPENAI_LIVE_MODEL || "gpt-live-1.1",
        store: false,
        delegation: { type: "client" },
        audio: { output: { voice: process.env.OPENAI_LIVE_VOICE || "marin" } },
        instructions: liveInstructions({ onRequest }),
      },
      transport: { type: "webrtc", sdp },
    }),
    signal: AbortSignal.timeout(20_000),
  }).catch(() => null);
  if (!upstream?.ok) {
    const err = upstream ? ((await upstream.json().catch(() => ({}))) as { error?: { code?: string } }).error : undefined;
    const code = String(err?.code ?? "").replace(/[^a-z0-9_-]/gi, "").slice(0, 48);
    console.warn(`live: session refused ${upstream?.status ?? "unreachable"} ${code}`);
    return Response.json({ error: `Live voice couldn't start (${[upstream?.status ?? "unreachable", code].filter(Boolean).join(" ")}).` }, { status: 502 });
  }
  const { transport } = (await upstream.json()) as { transport?: { sdp?: string } };
  if (!transport?.sdp?.startsWith("v=0")) return Response.json({ error: "Live voice sent back an invalid answer." }, { status: 502 });
  return Response.json({ sdp: transport.sdp });
}
