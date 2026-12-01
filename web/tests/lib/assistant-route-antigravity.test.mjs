import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import "../helpers/web-ts-alias-loader.mjs";
import { createStreamTextParser } from "../../src/lib/run-cli-support.mjs";

const clisUrl = pathToFileURL(path.join(import.meta.dirname, "../../src/lib/clis.ts")).href;
const cliStub = `import { KNOWN } from ${JSON.stringify(clisUrl)};
export const resolveCliOrFallback = (id) => {
  const spec = KNOWN.find((cli) => cli.id === id);
  return spec ? { spec, binPath: "/fixture/never-run" } : null;
};
export const cliSubstitutionNotice = () => null;
export const cliUnavailableError = () => ({ error: "Fixture CLI unavailable" });`;
const spawnStub = `import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
export function spawnHeadlessCli(binPath, args, options, fencing) {
  const plan = globalThis.__fakeAgAssistantRun;
  plan.spawned = { args, fencing };
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = null;
  child.pid = 0;
  child.kill = () => true;
  setTimeout(() => {
    for (const chunk of plan.stdout) child.stdout.write(chunk);
    for (const chunk of plan.stderr) child.stderr.write(chunk);
    child.stdout.end();
    child.stderr.end();
    setTimeout(() => child.emit("close", plan.code, null), 20);
  }, 5);
  return child;
}`;
register(`data:text/javascript,${encodeURIComponent(`
  export function resolve(specifier, context, nextResolve) {
    const stubs = ${JSON.stringify({ "@/lib/clis": cliStub, "@/lib/spawn-cli.mjs": spawnStub })};
    if (Object.hasOwn(stubs, specifier)) return { url: "data:text/javascript," + encodeURIComponent(stubs[specifier]), shortCircuit: true };
    return nextResolve(specifier, context);
  }
`)}`, import.meta.url);
const { POST } = await import("../../src/app/api/assistant/route.ts");

async function askAntigravity(t, plan) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "co-ag-assistant-"));
  const previousRoot = process.env.CAREER_OPS_ROOT;
  const previousCode = process.env.CAREER_OPS_CODE_ROOT;
  process.env.CAREER_OPS_ROOT = root;
  process.env.CAREER_OPS_CODE_ROOT = root;
  t.after(() => {
    if (previousRoot === undefined) delete process.env.CAREER_OPS_ROOT;
    else process.env.CAREER_OPS_ROOT = previousRoot;
    if (previousCode === undefined) delete process.env.CAREER_OPS_CODE_ROOT;
    else process.env.CAREER_OPS_CODE_ROOT = previousCode;
    delete globalThis.__fakeAgAssistantRun;
    fs.rmSync(root, { recursive: true, force: true });
  });
  globalThis.__fakeAgAssistantRun = { stdout: [], stderr: [], code: 0, ...plan };
  const response = await POST(new Request("http://fixture.invalid/api/assistant", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ message: "Review my top matches", cliId: "antigravity", history: [] }),
  }));
  assert.equal(response.status, 200);
  return { text: await response.text(), spawned: globalThis.__fakeAgAssistantRun.spawned };
}

test("assistant uses Antigravity streamArgs and parses text_delta JSONL", async (t) => {
  const { text, spawned } = await askAntigravity(t, {
    stdout: [
      `${JSON.stringify({ event: "init" })}\n`,
      `${JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "Hello " } })}\n`,
      `${JSON.stringify({ event: "step_update", step_update: { step_type: "tool", state: "ACTIVE", tool_name: "read_file" } })}\n`,
      `${JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "world." } })}\n`,
    ],
  });
  assert.equal(spawned.args[0], "--disable-slash-commands");
  assert.equal(spawned.args[1], "-p");
  assert.deepEqual(spawned.args.slice(-2), ["--output-format", "stream-json"]);
  assert.match(text, /Hello \nworld\./);
  assert.doesNotMatch(text, /step_update/);
  assert.doesNotMatch(text, /is the CLI authenticated/);
});

test("assistant surfaces Antigravity interrupted stderr without mislabeling as unauthenticated", async (t) => {
  const { text } = await askAntigravity(t, {
    stderr: ["error: interrupted\n"],
    code: 1,
  });
  assert.match(text, /\[Antigravity CLI\] error: interrupted/);
  assert.doesNotMatch(text, /is the CLI authenticated/);
});

test("createStreamTextParser handles split chunks for Claude and Antigravity", () => {
  const agChunks = [];
  const agErrors = [];
  const agParser = createStreamTextParser({
    cliId: "antigravity",
    onText: (s) => agChunks.push(s),
    onError: (e) => agErrors.push(e),
  });
  const line = `${JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "OK" } })}\n`;
  agParser.push(line.slice(0, 15));
  agParser.push(line.slice(15));
  agParser.push(JSON.stringify({ event: "error", error: { message: "boom" } }));
  agParser.flush();
  assert.deepEqual(agChunks, ["OK"]);
  assert.deepEqual(agErrors, ["boom"]);

  const claudeChunks = [];
  const claudeParser = createStreamTextParser({
    cliId: "claude",
    onText: (s) => claudeChunks.push(s),
  });
  claudeParser.push(`${JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { text: "hi" } } })}\n`);
  claudeParser.flush();
  assert.deepEqual(claudeChunks, ["hi"]);
});
