// Turns a Workers AI `stream: true` response (server-sent events) into text deltas.
// Accepts both formats the docs show for Llama 3.3: {"response": "..."} and
// OpenAI-style {"choices":[{"delta":{"content":"..."}}]}.
export async function* textDeltas(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!; // last piece may be a partial line
    for (const line of lines) {
      const text = parseLine(line);
      if (text) yield text;
    }
  }
  const text = parseLine(buffer + decoder.decode());
  if (text) yield text;
}

function parseLine(raw: string): string | undefined {
  const line = raw.trim();
  if (!line.startsWith("data:")) return; // blank lines, comments, event: lines
  const data = line.slice(5).trim();
  if (data === "[DONE]") return;
  const event = JSON.parse(data);
  return event.response ?? event.choices?.[0]?.delta?.content ?? undefined;
}
