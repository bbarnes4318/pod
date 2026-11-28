import { NextResponse } from "next/server";
import { e2eEnabled, setAuditionVoiceFailures } from "@/lib/e2eSeam";

// E2E-ONLY: arms line indices that the next line-by-line chemistry-audition
// voicing fails, so the "Voice the N missing lines" recovery can be exercised.
// Returns 404 unless E2E_TEST_MODE=1 (set only on the dev server the Playwright
// harness spawns), so this route does not exist for any real deployment.
export async function POST(req: Request) {
  if (!e2eEnabled()) return new NextResponse("Not found", { status: 404 });
  let lines: number[] = [];
  try { const b = await req.json(); lines = Array.isArray(b?.lines) ? b.lines.map(Number) : []; } catch { /* default none */ }
  setAuditionVoiceFailures(lines);
  return NextResponse.json({ ok: true, lines });
}
