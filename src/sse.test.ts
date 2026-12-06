import { test } from "node:test";
import assert from "node:assert/strict";
import { textDeltas } from "./sse.ts";

function streamOf(...parts: string[]) {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(c) {
      for (const p of parts) c.enqueue(enc.encode(p));
      c.close();
    },
  });
}

async function collect(stream: ReadableStream<Uint8Array>) {
  let out = "";
  for await (const t of textDeltas(stream)) out += t;
  return out;
}

test("legacy Workers AI format, events split across chunks", async () => {
  const s = streamOf('data: {"response":"Hel', 'lo"}\n\ndata: {"respo', 'nse":" world"}\n\n', "data: [DONE]\n\n");
  assert.equal(await collect(s), "Hello world");
});

test("OpenAI-style delta format", async () => {
  const s = streamOf(
    'data: {"choices":[{"delta":{"content":"a"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"b"}}]}\n\ndata: [DONE]\n\n',
  );
  assert.equal(await collect(s), "ab");
});

test("ignores usage-only events, comments, CRLF and a trailing event without newline", async () => {
  const s = streamOf(
    ": keepalive\r\n",
    'data: {"response":"x","usage":{"prompt_tokens":3}}\r\n\r\n',
    'data: {"response":"","usage":{"completion_tokens":1}}\n\n',
    'data: {"response":"y"}',
  );
  assert.equal(await collect(s), "xy");
});

test("a non-JSON data line throws instead of being silently dropped", async () => {
  await assert.rejects(collect(streamOf("data: {not json\n\n")));
});
