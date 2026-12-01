// Tests for runEvaluate's NDJSON stream handling, including evaluation gates.
//
// Run:  node --test tests/extension/run-evaluate.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";
import { runEvaluate } from "../../extension/lib/run-evaluate.js";

/** Stub global fetch with a body that emits the given NDJSON events. */
function stubFetch(events) {
  globalThis.fetch = async () => ({
    ok: true,
    body: new ReadableStream({
      start(controller) {
        const enc = new TextEncoder();
        for (const e of events) controller.enqueue(enc.encode(JSON.stringify(e) + "\n"));
        controller.close();
      },
    }),
  });
}

const base = {
  serverUrl: "http://127.0.0.1:3000",
  cliId: "antigravity",
  url: "https://apply.workable.com/flatgigs/j/4F290B09C1/",
  jdText: "Senior React Native Developer",
};

test("gated event invokes onGated with reason and message instead of falling through to onDone", async () => {
  stubFetch([
    { type: "status", label: "Working…" },
    { type: "text", text: "Stopped before scoring.\nVERDICT: N/A/5" },
    {
      type: "gated",
      reason: "agency_confirmation",
      message: "Confirm which agency submitted this role.",
      confirmationRequired: true,
    },
  ]);

  let gated = null;
  let doneCalled = false;
  let errorCalled = false;

  await runEvaluate({
    ...base,
    onStatus: () => {},
    onGated: (g) => { gated = g; },
    onDone: () => { doneCalled = true; },
    onError: () => { errorCalled = true; },
  });

  assert.deepEqual(gated, {
    reason: "agency_confirmation",
    message: "Confirm which agency submitted this role.",
    confirmationRequired: true,
  });
  assert.equal(doneCalled, false);
  assert.equal(errorCalled, false);
});

test("gated event without onGated falls back to onError with the gate message", async () => {
  stubFetch([
    {
      type: "gated",
      reason: "dealbreaker",
      message: "Outside target compensation range.",
      confirmationRequired: true,
    },
  ]);

  let errorMsg = null;
  let doneCalled = false;

  await runEvaluate({
    ...base,
    onStatus: () => {},
    onDone: () => { doneCalled = true; },
    onError: (msg) => { errorMsg = msg; },
  });

  assert.equal(errorMsg, "Outside target compensation range.");
  assert.equal(doneCalled, false);
});

test("done event carries score, summary, and pipeline report URL", async () => {
  stubFetch([
    { type: "status", label: "Saving report…" },
    {
      type: "done",
      score: 4.3,
      summary: "Strong React Native + offline-first match",
      reportNum: "077",
      appN: "77",
    },
  ]);

  let result = null;
  let errorCalled = false;

  await runEvaluate({
    ...base,
    onStatus: () => {},
    onDone: (r) => { result = r; },
    onError: () => { errorCalled = true; },
  });

  assert.equal(errorCalled, false);
  assert.deepEqual(result, {
    score: 4.3,
    summary: "Strong React Native + offline-first match",
    reportNum: "077",
    appN: "77",
    reportUrl: "http://127.0.0.1:3000/pipeline/77",
  });
});

test("stream ending without done, gated, error, or a score reports an error instead of unscored done", async () => {
  stubFetch([
    { type: "status", label: "Working…" },
  ]);

  let errorMsg = null;
  let doneCalled = false;

  await runEvaluate({
    ...base,
    onStatus: () => {},
    onDone: () => { doneCalled = true; },
    onError: (msg) => { errorMsg = msg; },
  });

  assert.equal(doneCalled, false);
  assert.equal(errorMsg, "Evaluation ended before finishing. Please retry.");
});

test("confirmAgency forwards flag in /api/run request body when enabled", async () => {
  let capturedBody = null;
  globalThis.fetch = async (_url, init) => {
    capturedBody = JSON.parse(init.body);
    return {
      ok: true,
      body: new ReadableStream({
        start(controller) {
          const enc = new TextEncoder();
          controller.enqueue(enc.encode(JSON.stringify({ type: "done", score: 3.9, summary: "Good match" }) + "\n"));
          controller.close();
        },
      }),
    };
  };

  await runEvaluate({
    ...base,
    confirmAgency: true,
    onStatus: () => {},
    onDone: () => {},
    onError: () => {},
  });

  assert.equal(capturedBody.confirmAgency, true);
});
