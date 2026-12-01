import { pathToFileURL } from "node:url";
import { buildConversationContext } from "@/lib/assistant-history.mjs";
import { spillOversizedPrompt } from "@/lib/oversized-prompt.mjs";
import { spawnHeadlessCli } from "@/lib/spawn-cli.mjs";
import { cliSubstitutionNotice, cliUnavailableError, resolveCliOrFallback } from "@/lib/clis";
import { careerOpsRoot, readMemory, doctorState, rootScript } from "@/lib/career-ops";
import { resolveCodeRoot } from "@/lib/core/code-root.mjs";
import { profileRef } from "@/lib/core/profile-path.mjs";
import { buildSystemPreamble } from "@/lib/assistant-preamble.mjs";
import { CAPS } from "@/lib/worker-capabilities.mjs";
import { scopeFrom } from "@/lib/claude-invocation.mjs";
import { fencingReport } from "@/lib/cli-fencing.mjs";
import { saveChatImage, deleteChatImage } from "@/lib/chat-attachment.mjs";
import { readPersonalizationState } from "@/lib/personalization-file.mjs";
import { readJsonObject } from "@/lib/json-body";
import { createKimiStderrFilter, createStreamTextParser } from "@/lib/run-cli-support.mjs";

// Deny list DERIVED, never hand-written: every one of the six advisor argvs
// that spelled its own omitted MultiEdit, which --permission-mode acceptEdits
// then auto-approves (#2185, #2507).
const ADVISOR_SCOPE = scopeFrom("Read,WebFetch,Glob,Grep");

/**
 * Human labels of the modes/_profile.md sections still identical to the template.
 * null = could not be determined (profile or template unreadable): the caller
 * must say so rather than report "filled" or ask for writes that would fail.
 */
async function personalizationGeneric(): Promise<string[] | null> {
  try {
    const core = await import(/* webpackIgnore: true */ pathToFileURL(rootScript("lib/personalization")).href);
    return readPersonalizationState(careerOpsRoot(), resolveCodeRoot(process.cwd(), process.env), core).sections
      .filter((s: { state: string }) => s.state !== "filled")
      .map((s: { heading: string }) => s.heading.replace(/^## Your /, "").toLowerCase());
  } catch {
    return null;
  }
}

export const runtime = "nodejs"; // child_process (spawn) requires the Node runtime
export const dynamic = "force-dynamic";
export const maxDuration = 300;
const ASSISTANT_TIMEOUT_MS = 240_000;

type Msg = { role: "user" | "assistant"; content: string };

export async function POST(req: Request) {
  const body = await readJsonObject<{ message?: string; cliId?: string; history?: Msg[]; pageContext?: string; image?: string }>(req);
  if (!body) return new Response(JSON.stringify({ error: "bad json" }), { status: 400 });
  const { message, cliId: requestedCliId, pageContext } = body;
  if (!message || !requestedCliId) {
    return new Response(JSON.stringify({ error: "message and cliId required" }), { status: 400 });
  }

  const resolved = resolveCliOrFallback(requestedCliId);
  if (!resolved) {
    const unavailable = cliUnavailableError(requestedCliId);
    return Response.json({ error: unavailable.error }, {
      status: 400,
      headers: { "X-Career-Ops-Fallback-Available": unavailable.installed.length > 0 ? "true" : "false" },
    });
  }
  const { spec, binPath } = resolved;
  // The CLI actually running: fencing and argv below are keyed on it.
  const cliId = spec.id;
  const substitution = cliSubstitutionNotice(resolved);

  // Image support rides on Claude Code's Read tool, which is multimodal for
  // image files — there's no separate "vision API" to call, just a file path
  // to hand the agent (already in allowedTools below). Other CLIs don't get
  // this guaranteed, so the attempt is scoped to Claude.
  //
  // A failed save (too large, unrecognized format) or a non-Claude CLI used
  // to drop the image with NO signal anywhere — the chat would just proceed
  // as if nothing was attached, and the model (correctly, from its position)
  // would report seeing no image, leaving the user staring at a picture they
  // clearly sent with no idea why it never arrived. imageWarning surfaces
  // that reason as the first thing the user sees instead.
  const isClaude = cliId === "claude";
  const isAntigravity = cliId === "antigravity" && typeof spec.streamArgs === "function";
  let imagePath: string | undefined;
  let imageWarning: string | undefined;
  if (body.image) {
    if (!isClaude) {
      imageWarning = `_(Image attachments need Claude Code — ${spec.name} can't read them, so this one was skipped.)_\n\n`;
    } else {
      const saved = saveChatImage({ root: careerOpsRoot(), dataUrl: body.image });
      if (saved.ok) imagePath = saved.path;
      else imageWarning = `_(Couldn't attach your image: ${saved.error}.)_\n\n`;
    }
  }

  let convo: string;
  try { convo = buildConversationContext(body.history ?? []); }
  catch { return Response.json({ error: "Invalid conversation history" }, { status: 400 }); }

  const pageLine = pageContext
    ? `\n\nCURRENT PAGE (the user is looking at this right now): ${pageContext}\nWhen the user's message is ambiguous ("this", "it", "apply", "evaluate this", "draft it"), assume it refers to what's on the current page.`
    : "";

  const memory = readMemory().trim();
  const memoryLine = memory
    ? `\n\nUSER MEMORY (from their profile — facts/preferences they want you to remember):\n${memory}\nRespect these preferences in your advice.`
    : "";

  // Ground the assistant in whether setup is actually done. Without this,
  // the home was correctly nudging for the missing PROFILE while the assistant,
  // given no state, restarted its onboarding script and asked for the CV again.
  const { hasCv, onboardingNeeded, missing } = doctorState();
  // Personalization sections still on the shipped template: the fourth
  // prerequisite is "present" the moment doctor auto-copies the template, so
  // doctorState alone would call a generic file "done". Section state is what
  // tells the assistant which parts of the brief are still not this person's.
  const generic = await personalizationGeneric();
  const personalizationLine = generic === null
    ? "\n- Personalization: could not be read right now — do NOT emit setPersonalization and do NOT say it is complete; if the user asks, tell them the personalization file could not be read"
    : generic.length
      ? `\n- Personalization still on the template (ask about these, then setPersonalization): ${generic.join(", ")}`
      : "\n- Personalization: filled";
  const setupLine = onboardingNeeded || generic === null || generic.length
    ? `\n\nSETUP STATE (authoritative — the SAME signal the home screen uses; trust it over guessing, and do NOT re-ask for anything already on file):\n- CV on file (cv.md): ${hasCv ? "YES — do NOT ask for it again; read it to be concrete" : "NO — this is the first thing to collect"}\n- Still missing: ${missing.length ? missing.join(", ") : "nothing"}${personalizationLine}\nWhen onboarding, START at the first item actually missing. If the CV is already on file, SKIP step 1 entirely and go straight to the next missing prerequisite (usually the profile — target roles, comp, location), then the personalization sections still on the template.`
    : `\n\nSETUP STATE: this user is fully set up (CV + profile + scanner + personalization all on file). Do NOT run onboarding or ask for a CV — just help them with what they actually asked.`;

  const rootLine = `\n\nYour working directory is ${careerOpsRoot()} — resolve relative paths against it and do not search for the project. Only read files if the question truly needs them; answer simple questions directly.`;
  const imageLine = imagePath
    ? `\n\nThe user attached an image with this message. Read it FIRST with the Read tool at this exact path before responding: ${imagePath}`
    : "";

  const prompt = `${buildSystemPreamble(profileRef(careerOpsRoot()))}${rootLine}${setupLine}${memoryLine}${pageLine}${imageLine}\n\n--- Conversation ---\n${convo}\nUser: ${message}\nAssistant:`;

  // Claude Code streams token-level deltas via stream-json + partial messages.
  // Other CLIs: pass their stdout through raw.
  // The chat CLI is READ-ONLY: all writes go through gated registry actions
  // (remember → /api/memory, setStatus → /api/status), never the CLI editing
  // files directly. Scope its tools so it can advise (read) but not blind-write.
  // allowedTools must be COMMA-separated; disallowedTools is the hard guardrail
  // so the advisor can read (and WebFetch) but never blind-writes or shells out.
  const argsFor = (p: string) => (isClaude
    ? [
        "-p",
        p,
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-mode",
        "acceptEdits",
        // --strict-mcp-config with no --mcp-config loads ZERO MCP servers, so the
        // tool lists here describe everything this agent can reach. Required for a
        // non-writing worker: without it a user MCP server could supply a write tool
        // the capability record forbids, and cli-fencing refuses to certify that (#2507).
        "--strict-mcp-config",
        "--allowedTools",
        ADVISOR_SCOPE.allowed,
        "--disallowedTools",
        ADVISOR_SCOPE.disallowed,
      ]
    : isAntigravity
      ? spec.streamArgs!(p)
      : spec.args(p));

  // The advisor reads and fetches but must never write — the same intent the
  // Claude branch spells as Read,WebFetch,Glob,Grep with Bash/Write/Edit denied.
  // networkReadOnly, not localReadOnly, because WebFetch is in that allow list.
  let child;
  let spill: ReturnType<typeof spillOversizedPrompt> | undefined;
  try {
    // This prompt is preamble + up to 24 messages / 24,000 characters of history
    // + 8,000 of earlier excerpts + memory + page context + the message. On a
    // filled profile that reaches the Windows 32,767-unit command-line cap, so the
    // spawn failed with an opaque ENAMETOOLONG: this was the one CLI route that
    // still built its argv from an unbounded prompt (every sibling spills —
    // /api/run #6743, the apply planner #7150, cv/ingest, explore/ai). A launch
    // that would not fit gets the prompt in a file under the data root and a
    // pointer in argv; a prompt that fits is passed as before.
    spill = spillOversizedPrompt({
      prompt,
      buildArgs: argsFor,
      binPath,
      fencing: { cliId, capabilities: CAPS.networkReadOnly },
      root: careerOpsRoot(),
    });
    child = spawnHeadlessCli(
      binPath,
      spill.args,
      { cwd: careerOpsRoot(), env: process.env },
      { cliId, capabilities: CAPS.networkReadOnly },
    );
  } catch (e) {
    spill?.cleanup?.();
    // Fencing refuses an argv that contradicts the capability record. Report it
    // in this route's own error shape rather than letting the throw escape POST
    // as an unhandled rejection and an unstructured 500.
    return Response.json({ error: e instanceof Error ? e.message : "failed to start the CLI" }, { status: 500 });
  }

  const encoder = new TextEncoder();
  // `closed` + kill timer in the OUTER scope so cancel() can flip `closed` before
  // the child's late handlers run — otherwise they enqueue onto an already-closed
  // controller and throw an uncaught "Controller is already closed" (see #1155).
  let closed = false;
  let timedOut = false;
  let sawStderrError = false;
  let killer: ReturnType<typeof setTimeout> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let emitted = false;
      killer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
      }, ASSISTANT_TIMEOUT_MS);
      const safeClose = () => {
        if (!closed) {
          closed = true;
          if (killer) clearTimeout(killer);
          if (imagePath) deleteChatImage(imagePath); // scratch file, done once the agent has read it
          // The spilled prompt file holds the conversation; it must not outlive
          // the response.
          spill?.cleanup?.();
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        }
      };
      const safeEnqueue = (s: string): boolean => {
        if (closed || !s) return false;
        try {
          controller.enqueue(encoder.encode(s));
          return true;
        } catch {
          closed = true; // controller already closed underneath us — stop, never crash
          return false;
        }
      };
      const emit = (s: string) => {
        if (safeEnqueue(s)) emitted = true;
      };
      const streamParser = (isClaude || isAntigravity)
        ? createStreamTextParser({
            cliId,
            onText: emit,
            onError: (err) => {
              sawStderrError = true;
              safeEnqueue(`\n[${spec.name}] ${err}\n`);
            },
          })
        : null;
      // Same honesty as /api/run: a runtime with no verified fencing mechanism
      // runs with its default access, and that must be visible rather than
      // inferred from which CLI happens to be selected (#2507). This stream is
      // plain text, so the notice is a leading line rather than an event.
      const fencing = fencingReport({ cliId, cliName: spec.name, capabilities: CAPS.networkReadOnly });
      if (fencing.notice) safeEnqueue(`⚠️ ${fencing.notice}\n\n`);
      if (substitution) safeEnqueue(`⚠️ ${substitution}\n\n`);

      if (imageWarning) emit(imageWarning);

      const kimiStderr = cliId === "kimi" ? createKimiStderrFilter() : null;
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        if (closed) return;
        if (!streamParser) {
          emit(d.toString());
          return;
        }
        streamParser.push(d.toString());
      });
      child.stderr.on("data", (d: string) => {
        if (timedOut) return;
        const s = d.toString();
        if (kimiStderr) {
          const errors = kimiStderr.push(s);
          if (errors) {
            sawStderrError = true;
            safeEnqueue(`\n[${spec.name}] ${errors}\n`);
          }
          return;
        }
        if (/error|not found|denied|fatal/i.test(s)) {
          sawStderrError = true;
          safeEnqueue(`\n[${spec.name}] ${s.trim()}\n`);
        }
      });
      child.on("error", (e) => {
        sawStderrError = true;
        safeEnqueue(`\n[error launching ${spec.name}: ${e.message}]`);
        safeClose();
      });
      child.on("close", () => {
        streamParser?.flush();
        const kimiTail = kimiStderr?.flush();
        if (kimiTail && !timedOut) {
          sawStderrError = true;
          safeEnqueue(`\n[${spec.name}] ${kimiTail}\n`);
        }
        if (timedOut) {
          safeEnqueue(
            `\n\n_(Timed out after ${Math.round(ASSISTANT_TIMEOUT_MS / 1000)}s before ${spec.name} finished — try a shorter question or re-run.)_`,
          );
        } else if (!emitted && !sawStderrError) {
          safeEnqueue("_(no output — is the CLI authenticated?)_");
        }
        safeClose();
      });
    },
    cancel() {
      closed = true;
      if (killer) clearTimeout(killer);
      if (imagePath) deleteChatImage(imagePath);
      // A client that disconnects never reaches safeClose, so the spilled prompt
      // is cleaned up here too.
      spill?.cleanup?.();
      try {
        child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
