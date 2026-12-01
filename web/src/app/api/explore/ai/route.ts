import { spawnHeadlessCli } from "@/lib/spawn-cli.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cliSubstitutionNotice, cliUnavailableError, resolveCliOrFallback } from "@/lib/clis";
import { careerOpsRoot, readMemory } from "@/lib/career-ops";
import { resolveCodeRoot } from "@/lib/core/code-root.mjs";
import { assembleDedupContext } from "@/lib/core/discover";
import { makeKnownOfferFilter } from "@/lib/explore-ai";
import { CAPS } from "@/lib/worker-capabilities.mjs";
import { scopeFrom } from "@/lib/claude-invocation.mjs";
import { fencingReport } from "@/lib/cli-fencing.mjs";
import { createKimiStderrFilter, createStreamTextParser } from "@/lib/run-cli-support.mjs";
import { codexFencingSupported } from "@/lib/cli-fencing-probe.mjs";
import { spillOversizedPrompt } from "@/lib/oversized-prompt.mjs";
import { readJsonObject } from "@/lib/json-body";
import { loadTargetingContext, formatTargetingBlock, formatSearchGuidance } from "@/lib/explore-targeting.mjs";

// Deny list DERIVED, never hand-written: every one of the six advisor argvs
// that spelled its own omitted MultiEdit, which --permission-mode acceptEdits
// then auto-approves (#2185, #2507).
const ADVISOR_SCOPE = scopeFrom("Read,WebFetch,WebSearch,Glob,Grep");

// Isolation and output flags this route adds to the exec argv itself — not
// permission, so not fencing's (#2507), but a Codex build missing one breaks the
// run just as thoroughly, so the capability gate below checks them too.
const CODEX_ISOLATION_FLAGS = ["--strict-config", "--ignore-user-config", "--ephemeral", "--skip-git-repo-check"];
const CODEX_OUTPUT_FLAG = "--output-last-message";

// AI search orchestrates modes/discover.md by running the USER'S configured CLI
// headless (CLI-agnostic, like the assistant). Web hunting is slow → generous
// budget. The agent is a PROPOSER: Write/Edit/Bash are disabled so it structurally
// cannot persist; the only writes happen when the user later ADDs a candidate.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 600;

const OUTPUT_CONTRACT = `

--- OUTPUT CONTRACT (the career-ops WEB is parsing your stream) ---
You are the AI Job Search Proposer running headless for the career-ops Web dashboard.
Your mission is to search the live web for real, active, open job postings that match the User Intent and Candidate Constraints below.
(Note: You are a pure proposer in read-only mode — Write/Edit/Bash are disabled; do not attempt to run CLI tools or edit files).
- Emit each candidate as ONE line, never inside a code fence:
  <<offer:{"url":"…","title":"…","company":"…","location":"…","source":"ai-search","why":"…","postedHint":"…","ats":"…","verification":"unconfirmed"}>>
  Valid JSON, one per line, the moment you find an eligible opening — stream them as you go.
- Between envelopes, narrate briefly (plain text) what you're searching — shown live as your reasoning in the UI.
- Be frugal (~3–6 targeted searches, stop at a strong set of 3–8 high-quality candidates).
- STRICT CANDIDATE ELIGIBILITY: ONLY propose openings where the candidate is eligible to work based on the Candidate Targeting & Eligibility Constraints below. If a posting is geo-fenced to US/Canada/UK or requires citizenship/local work authorization the candidate does not have, DISCARD it immediately. For eligible roles, do not prematurely reject for minor skill nuances (the A–F evaluation evaluates full technical fit later).
- DISTINGUISH GLOBAL VS DOMESTIC CONTRACTORS: If user asks for "freelance" or "contract", REJECT domestic-only contract roles (e.g. Canadian residents only, US W-2/1099 only). Only propose roles open to international/worldwide contractors or candidates in the allowed regions.
- DIRECT APPLICATION LINKS ONLY: Emit direct job posting URLs on ATS platforms (Greenhouse, Lever, Ashby, Workday, SmartRecruiters, etc.) or company career portals. NEVER propose aggregated job boards (LinkedIn search results, Indeed search URLs) or expired listings.
- EXPLAIN COMPATIBILITY IN "why": State why this matches the user's search AND how the candidate is eligible (e.g., "Worldwide remote contractor role", "Dubai on-site with visa sponsorship", "India remote").
- DEDUP: skip anything already known below; don't re-propose the user's existing companies or known URLs.
`;

export async function POST(req: Request) {
  const body = await readJsonObject<{ query?: string; cliId?: string }>(req);
  if (!body) return Response.json({ error: "bad json" }, { status: 400 });
  const query = (body.query || "").trim();
  const requestedCliId = body.cliId;
  if (!query || !requestedCliId) return Response.json({ error: "query and cliId required" }, { status: 400 });

  const resolved = resolveCliOrFallback(requestedCliId);
  if (!resolved) return Response.json(cliUnavailableError(requestedCliId), { status: 404 });
  const { spec, binPath } = resolved;
  // The CLI actually running: the Codex isolation probe, fencing and argv below
  // are all keyed on it.
  const cliId = spec.id;
  const substitution = cliSubstitutionNotice(resolved);

  // Read the CANONICAL mode at request time — single source of truth, never a
  // homegrown prompt. Missing (older core) → graceful 400 so the Scan tab stays usable.
  let mode: string;
  try {
    mode = fs.readFileSync(path.join(resolveCodeRoot(process.cwd(), process.env), "modes", "discover.md"), "utf8");
  } catch {
    return Response.json({ code: "MODE_MISSING", error: "AI search needs a newer career-ops — update to enable it." }, { status: 400 });
  }

  const dataRoot = careerOpsRoot();
  const targeting = loadTargetingContext(dataRoot);
  const targetingBlock = formatTargetingBlock(targeting);
  const searchGuidance = formatSearchGuidance(query, targeting);

  const { lines, urls: knownUrls } = assembleDedupContext();
  const memory = readMemory();
  const memoryLine = memory.trim() ? `\n\nWHAT YOU KNOW ABOUT THE USER (persistent memory):\n${memory.trim()}` : "";
  const knownBlock = lines.length ? `\n\n--- ALREADY KNOWN (dedup — do NOT propose these) ---\n${lines.join("\n")}` : "";
  const prompt = `${mode}${OUTPUT_CONTRACT}${targetingBlock}${memoryLine}${knownBlock}\n\n${searchGuidance}\n\n--- USER INTENT ---\n${query}\n`;

  const isClaude = cliId === "claude";
  const isCodex = cliId === "codex";
  const isAntigravity = cliId === "antigravity" && typeof spec.streamArgs === "function";

  if (isCodex && !(await codexFencingSupported(binPath, { alsoRequiresInExec: [...CODEX_ISOLATION_FLAGS, CODEX_OUTPUT_FLAG] }))) {
    return Response.json(
      {
        code: "CODEX_UNSUPPORTED",
        error:
          "Codex CLI does not support the required read-only execution flags. Update Codex and try again.",
      },
      { status: 400 },
    );
  }

  // The complete mode, memory and dedup context are embedded in `prompt`.
  // Codex runs in an empty temporary cwd and writes only its final assistant
  // response to a dedicated file. Its normal console transcript includes the
  // full prompt and must never be forwarded to the Web UI.
  let childCwd: string;

  if (isCodex) {
    try {
      childCwd = fs.mkdtempSync(
        path.join(os.tmpdir(), "career-ops-codex-"),
      );
    } catch {
      return Response.json(
        {
          code: "CODEX_TEMP_DIR_FAILED",
          error: "AI search could not create an isolated Codex workspace.",
        },
        { status: 400 },
      );
    }
  } else {
    childCwd = careerOpsRoot();
  }

  const codexResultFile = isCodex
    ? path.join(childCwd, "final-response.txt")
    : undefined;

  const buildArgs = (p: string) => isClaude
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
    : isCodex
      ? [
          // Isolation and output only. Approval policy, the sandbox and web
          // access were spelled here by #2361 and now come from fencing, which
          // applies them to every Codex spawn instead of the one route that
          // remembered — and refuses this argv outright if it spells them again.
          "exec",
          ...CODEX_ISOLATION_FLAGS,
          CODEX_OUTPUT_FLAG,
          codexResultFile!,
          p,
        ]
      : isAntigravity
        ? spec.streamArgs!(p)
        : spec.args(p);

  // POSIX detached children become process-group leaders. Keeping stdio
  // piped means Node still tracks the Codex process normally.
  const useCodexProcessGroup =
    isCodex && process.platform !== "win32";

  // Declared BEFORE the spawn: fencing can refuse the argv, and the temporary
  // workspace already exists by then. Without this the refusal path would leak
  // one directory per rejected request.
  const cleanupChildCwd = () => {
    if (!isCodex) return;
    try {
      fs.rmSync(childCwd, { recursive: true, force: true });
    } catch {
      /* best-effort temporary-directory cleanup */
    }
  };

  // Proposer-not-writer, as the Claude branch above spells it: Read + WebFetch +
  // WebSearch allowed, every write tool denied. Its web use is search-shaped —
  // it hunts for postings rather than being handed a url to retrieve — so
  // `search`, not the costlier `networkReadOnly`: that is what lets Codex keep
  // the genuine read-only sandbox #2361 gave this route instead of trading it
  // for a writable workspace. Claude is unaffected; its tools are not sandboxed
  // and it still gets WebFetch (see ADVISOR_SCOPE).
  let child;
  let spill: ReturnType<typeof spillOversizedPrompt> | undefined;
  try {
    // The prompt carries the whole modes/_profile.md (readMemory) after the
    // discover mode, the same profile /api/run spills for (#6743). A long one
    // takes the launch past the Windows command line (32,767 UTF-16 units, an
    // opaque `spawn ENAMETOOLONG`). A launch that would not fit gets the prompt
    // in a file in the worker's own cwd, with a pointer in argv; the scope here
    // includes Read, and Codex reads its own temporary workspace. A prompt that
    // fits is passed as before.
    spill = spillOversizedPrompt({
      prompt,
      buildArgs,
      binPath,
      fencing: { cliId, capabilities: CAPS.webSearchOnly },
      root: childCwd,
    });
    child = spawnHeadlessCli(
      binPath,
      spill.args,
      { cwd: childCwd, env: process.env, detached: useCodexProcessGroup },
      { cliId, capabilities: CAPS.webSearchOnly },
    );
  } catch (e) {
    // Fencing refuses an argv that contradicts the capability record. Report it
    // in this route's own error shape rather than letting the throw escape POST
    // as an unhandled rejection and an unstructured 500.
    spill?.cleanup?.();
    cleanupChildCwd();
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
  let forceKill: ReturnType<typeof setTimeout> | undefined;

  const isCodexProcessGroupAlive = () => {
    if (!useCodexProcessGroup || !child.pid) return false;

    try {
      process.kill(-child.pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const clearTerminationTimers = () => {
    if (killer) {
      clearTimeout(killer);
      killer = undefined;
    }

    // If the group leader exited but a descendant ignored SIGTERM, retain the
    // SIGKILL fallback until the remaining process group is gone.
    if (forceKill && !isCodexProcessGroupAlive()) {
      clearTimeout(forceKill);
      forceKill = undefined;
    }
  };

  const signalChild = (signal: NodeJS.Signals): boolean => {
    if (useCodexProcessGroup && child.pid) {
      try {
        process.kill(-child.pid, signal);
        return true;
      } catch {
        /* group may already be gone; fall back to the direct child */
      }
    }

    try {
      return child.kill(signal);
    } catch {
      return false;
    }
  };

  const terminateChild = () => {
    const termSent = signalChild("SIGTERM");

    if (!isCodex || !termSent || forceKill) return;

    forceKill = setTimeout(() => {
      signalChild("SIGKILL");
      forceKill = undefined;
    }, 5_000);

    forceKill.unref?.();
  };

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let emitted = false;
      let codexStderr = "";
      killer = setTimeout(() => {
        timedOut = true;
        terminateChild();
      }, 480_000);
      const safeClose = () => {
        if (!closed) {
          closed = true;
          clearTerminationTimers();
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
      // The AI's own text goes through the known-URL filter: an offer the user
      // already has is dropped here, so the browser never needs the whole set.
      // `emitted` still records that the CLI produced output, even when every
      // offer in it was a known one.
      const knownFilter = makeKnownOfferFilter(knownUrls);
      const emitAi = (s: string) => {
        if (!s) return;
        emitted = true;
        safeEnqueue(knownFilter.feed(s));
      };
      const streamParser = (isClaude || isAntigravity)
        ? createStreamTextParser({
            cliId,
            onText: emitAi,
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
      const fencing = fencingReport({ cliId, cliName: spec.name, capabilities: CAPS.webSearchOnly });
      if (fencing.notice) safeEnqueue(`⚠️ ${fencing.notice}

`);
      if (substitution) safeEnqueue(`⚠️ ${substitution}\n\n`);

      const kimiStderr = cliId === "kimi" ? createKimiStderrFilter() : null;
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        if (closed) return;

        // Codex's authoritative response is read from codexResultFile after
        // process completion. Drain but do not forward its console transcript.
        if (isCodex) return;

        if (!streamParser) {
          emitAi(d.toString());
          return;
        }
        streamParser.push(d.toString());
      });
      child.stderr.on("data", (d: string) => {
        const s = d.toString();

        if (isCodex) {
          // Normal Codex stderr contains session metadata and the complete
          // prompt. Retain only a bounded private diagnostic signal and never
          // stream it during a successful request.
          codexStderr = (codexStderr + s).slice(-16_000);
          return;
        }

        if (timedOut) return;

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
        safeEnqueue(`
[error launching ${spec.name}: ${e.message}]`);
        spill?.cleanup?.();
        cleanupChildCwd();
        safeClose();
      });

      child.on("close", (code) => {
        clearTerminationTimers();
        streamParser?.flush();
        const kimiTail = kimiStderr?.flush();
        if (kimiTail && !timedOut) {
          sawStderrError = true;
          safeEnqueue(`\n[${spec.name}] ${kimiTail}\n`);
        }
        // The worker is gone, so its spilled prompt is no longer needed.
        spill?.cleanup?.();

        if (closed) {
          cleanupChildCwd();
          return;
        }

        if (isCodex) {
          let finalText = "";

          try {
            if (codexResultFile && fs.existsSync(codexResultFile)) {
              finalText = fs.readFileSync(codexResultFile, "utf8").trim();
            }
          } catch {
            /* handled below as missing final output */
          }

          if (finalText) {
            emitAi(finalText);
            safeEnqueue(knownFilter.flush());
          } else if (code !== 0) {
            const diagnosticText = codexStderr.trim();
            const diagnosticsCaptured = diagnosticText.length > 0;

            if (diagnosticsCaptured) {
              const lowerDiagnostics = diagnosticText.toLowerCase();
              const diagnosticMarkers = [
                "error",
                "fatal",
                "failed",
                "denied",
                "not found",
                "invalid",
                "unsupported",
              ].filter((marker) => lowerDiagnostics.includes(marker));

              // Codex stderr may contain the complete user prompt. Log only
              // bounded metadata and marker categories, never its contents.
              console.error("[Codex AI search exited without a final response]", {
                exitCode: code ?? "unknown",
                stderrBytes: Buffer.byteLength(diagnosticText, "utf8"),
                stderrLines: diagnosticText.split(/\r?\n/).length,
                diagnosticMarkers,
              });
            }

            safeEnqueue(
              `
[Codex exited with code ${code ?? "unknown"}${
                diagnosticsCaptured ? "; diagnostic output captured" : ""
              }]
`,
            );
          } else if (!emitted) {
            safeEnqueue("_(no final output from Codex)_");
          }

          cleanupChildCwd();
          safeClose();
          return;
        }

        safeEnqueue(knownFilter.flush());
        if (timedOut) {
          safeEnqueue(
            `\n\n_(Timed out after 480s before ${spec.name} finished — try narrowing the search or re-running.)_`,
          );
        } else if (!emitted && !sawStderrError) {
          safeEnqueue("_(no output — is the CLI authenticated?)_");
        }
        safeClose();
      });
    },
    cancel() {
      closed = true;

      if (killer) {
        clearTimeout(killer);
        killer = undefined;
      }

      terminateChild();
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
