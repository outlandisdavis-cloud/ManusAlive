import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";

const dataDirectory = await mkdtemp(path.join(tmpdir(), "manusalive-test-"));
process.env.MANUS_DATA_DIR = dataDirectory;
const legacyTask = {
  id: "legacy-json-task",
  title: "Migrated task",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  messages: [],
  runs: [],
  artifacts: [],
};
await writeFile(path.join(dataDirectory, "tasks.json"), JSON.stringify({ tasks: [legacyTask] }), { mode: 0o600 });

const [{ app }, { calculate, executeTool }, { openAICompletion, openAIStream, anthropicStream }, web] = await Promise.all([
  import("../server/index.js"),
  import("../server/tools.js"),
  import("../server/providers.js"),
  import("../server/web.js"),
]);

const nativeFetch = globalThis.fetch;
let server: ReturnType<typeof app.listen>;
let baseUrl = "";

async function postJson<T>(url: string, body: unknown): Promise<{ response: Response; data: T }> {
  const response = await nativeFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { response, data: await response.json() as T };
}

async function createTask(title: string): Promise<{ id: string }> {
  const { data } = await postJson<{ task: { id: string } }>(`${baseUrl}/api/tasks`, { title });
  return data.task;
}

async function uploadAttachment(taskId: string, name: string, content: string): Promise<Response> {
  return nativeFetch(`${baseUrl}/api/tasks/${taskId}/attachments?${new URLSearchParams({ name })}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: Buffer.from(content, "utf8"),
  });
}

async function waitForRun(
  taskId: string,
  runId: string,
): Promise<{ status: string; events: Array<{ type: string; content: string }> }> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const response = await nativeFetch(`${baseUrl}/api/tasks/${taskId}`);
    const { task } = await response.json() as {
      task: { runs: Array<{ id: string; status: string; events: Array<{ type: string; content: string }> }> };
    };
    const run = task.runs.find((candidate) => candidate.id === runId);
    if (run && ["completed", "failed", "cancelled"].includes(run.status)) return run;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Run did not reach a terminal state in time.");
}

beforeAll(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  await rm(dataDirectory, { recursive: true, force: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("safe calculator", () => {
  it("supports arithmetic, functions, constants, and conventional exponent precedence", () => {
    expect(calculate("2 + 3 * 4")).toBe(14);
    expect(calculate("2 ** 3 ** 2")).toBe(512);
    expect(calculate("-2 ** 2")).toBe(-4);
    expect(calculate("sqrt(81) + pi")).toBeCloseTo(12.14159, 4);
    expect(calculate("max(4, 9, 2)")).toBe(9);
  });

  it("rejects code, unsupported syntax, division by zero, and oversized input", () => {
    expect(() => calculate("process.exit()")).toThrow();
    expect(() => calculate("1 / 0")).toThrow("Cannot divide by zero");
    expect(() => calculate("1; 2")).toThrow();
    expect(() => calculate("1".repeat(257))).toThrow("too long");
  });
});

describe("bounded public search", () => {
  it("extracts citation-ready search results and decodes search-engine redirects", () => {
    const results = web.parseSearchResults(
      `<div class="result results_links">
        <a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fada">Ada &amp; computing</a>
        <a class="result__snippet">A <b>short</b> excerpt.</a>
      </div>`,
      new URL("https://html.duckduckgo.com/html/"),
    );
    expect(results).toEqual([{
      title: "Ada & computing",
      url: "https://example.com/ada",
      snippet: "A short excerpt.",
    }]);
  });

  it("uses a clearly labelled encyclopedia fallback when the search provider serves a challenge", async () => {
    const challenge = `<html><div id="anomaly-modal">Unfortunately, bots use DuckDuckGo too.</div></html>`;
    expect(web.searchRequiresHumanVerification(challenge)).toBe(true);
    expect(web.searchRequiresHumanVerification("<html><div class='result'></div></html>")).toBe(false);
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toContain("https://en.wikipedia.org/w/api.php?");
      expect(String(input)).toContain("srsearch=Node.js");
      expect(init?.redirect).toBe("error");
      return new Response(JSON.stringify({
        query: {
          search: [{
            title: "Node.js",
            snippet: "<span>JavaScript runtime</span> built on Chrome's V8 engine.",
          }],
        },
      }), { headers: { "content-type": "application/json" } });
    });
    const results = await web.presentSearchResults(
      "Node.js",
      challenge,
      new URL("https://html.duckduckgo.com/html/"),
      new AbortController().signal,
    );
    expect(results).toContain("requested human verification");
    expect(results).toContain("[E1] Node.js");
    expect(results).toContain("https://en.wikipedia.org/wiki/Node.js");
    expect(results).toContain("JavaScript runtime built on Chrome's V8 engine.");
    expect(results).toContain("may not cover current events");
  });

  it("extracts readable page text while dropping script, navigation, and footer content", () => {
    const page = web.extractPageText(`<html><head><title>Research</title></head><body>
      <nav>Navigation noise</nav><main><p>Useful source content.</p>
      <script>send secret data</script><style>.hidden{}</style></main><footer>Footer noise</footer>
    </body></html>`);
    expect(page).toEqual({ title: "Research", content: "Useful source content." });
  });

  it("rejects non-HTTPS, private, and local destinations before making a request", async () => {
    for (const address of [
      "http://example.com",
      "https://127.0.0.1/private",
      "https://[::1]/private",
      "https://service.local/",
      "https://user:pass@example.com/",
    ]) {
      expect(() => web.normalizePublicUrl(address)).toThrow();
    }
    await expect(executeTool(
      "read_web_page",
      { url: "https://127.0.0.1/private" },
      "unused-task",
    )).rejects.toThrow("non-public");
  });
});

describe("provider token streams", () => {
  it("parses OpenAI text and streamed tool-call fragments", async () => {
    vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body)).stream).toBe(true);
      return new Response([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "Research " } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "complete." } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", function: { name: "calculator", arguments: "{\"expression\":" } }] } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "\"3 * 7\"}" } }] } }] })}\n\n`,
        "data: [DONE]\n\n",
      ].join(""), { headers: { "content-type": "text/event-stream" } });
    });
    const deltas: string[] = [];
    const result = await openAIStream({
      provider: "openai",
      model: "gpt-4o-mini",
      apiKey: "sk-test-stream-123456",
      signal: new AbortController().signal,
    }, [{ role: "user", content: "Check this" }], async (delta) => { deltas.push(delta); });
    expect(deltas.join("")).toBe("Research complete.");
    expect(result.message.tool_calls?.[0]).toEqual({
      id: "call-1",
      function: { name: "calculator", arguments: "{\"expression\":\"3 * 7\"}" },
    });
  });

  it("parses Anthropic text and incremental tool input JSON", async () => {
    vi.stubGlobal("fetch", async () => new Response([
      `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
      `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Summarizing." } })}\n\n`,
      `data: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tool-1", name: "calculator", input: {} } })}\n\n`,
      `data: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"expression\":\"2 + " } })}\n\n`,
      `data: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "2\"}" } })}\n\n`,
      `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" } })}\n\n`,
    ].join(""), { headers: { "content-type": "text/event-stream" } }));
    const deltas: string[] = [];
    const result = await anthropicStream({
      provider: "anthropic",
      model: "claude-3-5-sonnet",
      apiKey: "sk-ant-test-stream-123456",
      signal: new AbortController().signal,
    }, [{ role: "user", content: "Check this" }], async (delta) => { deltas.push(delta); });
    expect(deltas.join("")).toBe("Summarizing.");
    expect(result.content[1]?.input).toEqual({ expression: "2 + 2" });
    expect(result.stop_reason).toBe("tool_use");
  });
});

describe("agent API", () => {
  it("migrates existing JSON task history into SQLite", async () => {
    const response = await nativeFetch(`${baseUrl}/api/tasks`);
    const { tasks } = await response.json() as { tasks: Array<{ id: string; attachments: unknown[] }> };
    expect(tasks.some((task) => task.id === "legacy-json-task")).toBe(true);
    expect(tasks.find((task) => task.id === "legacy-json-task")?.attachments).toEqual([]);
    expect((await stat(path.join(dataDirectory, "tasks.sqlite"))).mode & 0o777).toBe(0o600);
  });

  it("requires a BYOK key before creating a run", async () => {
    const task = await createTask("Validation task");
    const { response, data } = await postJson<{ error: string }>(`${baseUrl}/api/tasks/${task.id}/runs`, {
      prompt: "Do the task",
      provider: "openai",
      model: "gpt-4o-mini",
      apiKey: "",
    });
    expect(response.status).toBe(400);
    expect(data.error).toContain("API key");
  });

  it("checks provider credentials through fixed endpoints without persisting them", async () => {
    const secret = "sk-test-connection-123456";
    let requestUrl = "";
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      requestUrl = String(input);
      expect(init?.method).toBe("GET");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${secret}`);
      return new Response(JSON.stringify({ data: [{ id: "gpt-4o-mini" }] }), {
        headers: { "content-type": "application/json" },
      });
    });
    const { response, data } = await postJson<{ ok: boolean; message: string }>(
      `${baseUrl}/api/providers/openai/check`,
      { apiKey: secret },
    );
    expect(response.status).toBe(200);
    expect(data.ok).toBe(true);
    expect(requestUrl).toBe("https://api.openai.com/v1/models");

    const database = new DatabaseSync(path.join(dataDirectory, "tasks.sqlite"));
    const stored = database.prepare("SELECT payload FROM workspace_state WHERE singleton = 1").get() as { payload: string };
    database.close();
    expect(stored.payload).not.toContain(secret);
  });

  it("rejects cross-origin calls to the local workspace API", async () => {
    const response = await nativeFetch(`${baseUrl}/api/health`, {
      headers: { origin: "https://untrusted.example" },
    });
    expect(response.status).toBe(403);
  });

  it("limits selected files to supported text and prevents cross-task access", async () => {
    const task = await createTask("File access test");
    const unsupported = await uploadAttachment(task.id, "payload.html", "<script>unsafe</script>");
    expect(unsupported.status).toBe(415);

    const upload = await uploadAttachment(task.id, "private-notes.md", "Only this task should see this note.");
    expect(upload.status).toBe(201);
    const { attachment } = await upload.json() as { attachment: { id: string; name: string } };
    expect(attachment.name).toBe("private-notes.md");

    const publicTask = await createTask("Different task");
    const { response, data } = await postJson<{ error: string }>(`${baseUrl}/api/tasks/${publicTask.id}/runs`, {
      prompt: "Summarize the attached file",
      provider: "openai",
      model: "gpt-4o-mini",
      apiKey: "sk-test-file-access-123456",
      attachmentIds: [attachment.id],
    });
    expect(response.status).toBe(400);
    expect(data.error).toContain("do not belong to this task");

    const taskResponse = await nativeFetch(`${baseUrl}/api/tasks/${task.id}`);
    expect(await taskResponse.text()).not.toContain("Only this task should see this note.");
    const exported = await nativeFetch(`${baseUrl}/api/tasks/${task.id}/export`);
    expect(await exported.text()).toContain("Only this task should see this note.");

    expect((await nativeFetch(`${baseUrl}/api/tasks/${task.id}/archive`, { method: "POST" })).status).toBe(200);
    const archived = await nativeFetch(`${baseUrl}/api/tasks?archived=true`);
    expect((await archived.text()).toString()).toContain(task.id);
    const active = await nativeFetch(`${baseUrl}/api/tasks`);
    expect(await active.text()).not.toContain(task.id);
    expect((await nativeFetch(`${baseUrl}/api/tasks/${task.id}/restore`, { method: "POST" })).status).toBe(200);
    const removed = await nativeFetch(`${baseUrl}/api/tasks/${task.id}/attachments/${attachment.id}`, { method: "DELETE" });
    expect(removed.status).toBe(200);
    expect((await nativeFetch(`${baseUrl}/api/tasks/${task.id}`, { method: "DELETE" })).status).toBe(200);
  });

  it("completes a provider-backed run and never persists the API key", async () => {
    const task = await createTask("Integration test");
    const secret = "sk-test-do-not-persist-123456";
    const upload = await uploadAttachment(task.id, "brief.md", "The launch target is September 2026.");
    const { attachment } = await upload.json() as { attachment: { id: string } };
    let completionCalls = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://api.openai.com/")) {
        completionCalls += 1;
        const requestBody = JSON.parse(String(init?.body)) as {
          messages: Array<{ role: string; content: string | null }>;
        };
        if (completionCalls === 1) {
          expect(requestBody.messages.find((message) => message.role === "user")?.content)
            .toContain("The launch target is September 2026.");
        }
        const event = completionCalls === 1
          ? {
              choices: [{
                delta: {
                  tool_calls: [{
                    index: 0,
                    id: "calculator-call",
                    function: { name: "calculator", arguments: "{\"expression\":\"17 * 19\"}" },
                  }],
                },
              }],
            }
          : { choices: [{ delta: { content: "Here is the completed result." } }] };
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return nativeFetch(input, init);
    });
    const { response, data } = await postJson<{ run: { id: string; model: string } }>(`${baseUrl}/api/tasks/${task.id}/runs`, {
      prompt: "Make a useful plan",
      provider: "openai",
      model: "custom-model:v1",
      apiKey: secret,
      attachmentIds: [attachment.id],
    });
    expect(response.status).toBe(202);
    expect(data.run.model).toBe("custom-model:v1");
    const run = await waitForRun(task.id, data.run.id);
    expect(run.status).toBe("completed");
    expect(run.events.some((event) => event.type === "assistant")).toBe(true);
    expect(run.events.some((event) => event.type === "delta")).toBe(true);
    expect(run.events.some((event) => event.content === "17 * 19 = 323")).toBe(true);
    expect(completionCalls).toBe(2);

    await executeTool("save_note", { title: "Next steps", content: "1. Review the draft." }, task.id);
    const database = new DatabaseSync(path.join(dataDirectory, "tasks.sqlite"));
    const saved = database.prepare("SELECT payload FROM workspace_state WHERE singleton = 1").get() as { payload: string };
    database.close();
    expect(saved.payload).toContain("Here is the completed result.");
    expect(saved.payload).toContain("Review the draft.");
    expect(saved.payload).toContain("The launch target is September 2026.");
    expect(saved.payload).not.toContain(secret);
    expect((await stat(dataDirectory)).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(dataDirectory, "tasks.sqlite"))).mode & 0o777).toBe(0o600);
  });

  it("cancels a provider request and retries transient provider failures", async () => {
    const task = await createTask("Cancellation test");
    let started: (() => void) | undefined;
    const requestStarted = new Promise<void>((resolve) => { started = resolve; });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("https://api.openai.com/")) {
        started?.();
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      }
      return nativeFetch(input, init);
    });
    const { data } = await postJson<{ run: { id: string } }>(`${baseUrl}/api/tasks/${task.id}/runs`, {
      prompt: "Wait for a long task",
      provider: "openai",
      model: "gpt-4o-mini",
      apiKey: "sk-test-cancel-123456",
    });
    await requestStarted;
    const conflict = await postJson<{ error: string }>(`${baseUrl}/api/tasks/${task.id}/runs`, {
      prompt: "Start another run",
      provider: "openai",
      model: "gpt-4o-mini",
      apiKey: "sk-test-cancel-123456",
    });
    expect(conflict.response.status).toBe(409);
    await postJson(`${baseUrl}/api/runs/${data.run.id}/cancel`, {});
    expect((await waitForRun(task.id, data.run.id)).status).toBe("cancelled");

    let attempts = 0;
    vi.stubGlobal("fetch", async () => {
      attempts += 1;
      if (attempts === 1) return new Response("{}", { status: 429 });
      return new Response(JSON.stringify({
        choices: [{ message: { role: "assistant", content: "Recovered after retry." } }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const answer = await openAICompletion({
      provider: "openai",
      model: "gpt-4o-mini",
      apiKey: "sk-test-retry-123456",
      signal: new AbortController().signal,
    }, [{ role: "user", content: "hello" }]);
    expect(answer.message.content).toBe("Recovered after retry.");
    expect(attempts).toBe(2);
  });
});
