import type { ProviderId } from "../shared/types.js";
import { models } from "../shared/models.js";
import { agentTools } from "./tools.js";
import { systemPrompt } from "./prompt.js";

export { models };

export interface ProviderOptions {
  provider: ProviderId;
  model: string;
  apiKey: string;
  signal: AbortSignal;
}

export interface OpenAIToolCall {
  id: string;
  function: { name: string; arguments: string };
}

export interface OpenAIMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

export interface OpenAICompletion {
  message: OpenAIMessage;
}

export interface AnthropicBlock {
  type: "text" | "tool_use" | string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
}

export interface AnthropicCompletion {
  content: AnthropicBlock[];
  stop_reason: string | null;
}

interface ProviderError extends Error {
  retryable: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isOpenAIMessage(value: unknown): value is OpenAIMessage {
  if (!isRecord(value) || value.role !== "assistant") return false;
  if (value.content !== undefined && value.content !== null && typeof value.content !== "string") return false;
  if (value.tool_calls === undefined) return true;
  return Array.isArray(value.tool_calls) && value.tool_calls.every((call) =>
    isRecord(call) &&
    typeof call.id === "string" &&
    isRecord(call.function) &&
    typeof call.function.name === "string" &&
    typeof call.function.arguments === "string",
  );
}

function waitBeforeRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new DOMException("Run cancelled.", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function providerError(status: number): ProviderError {
  const messages: Record<number, string> = {
    400: "The provider rejected the request. Check the selected model and try again.",
    401: "The provider rejected this API key. Check the key and try again.",
    403: "This API key does not have permission to use the selected model.",
    404: "The selected model was not found. Choose another supported model.",
    429: "The provider is rate-limiting requests. Wait a moment and retry.",
  };
  const error = new Error(messages[status] ?? (
    status >= 500 ? "The AI provider is temporarily unavailable. Retry in a moment." :
      `The AI provider returned HTTP ${status}.`
  )) as ProviderError;
  error.retryable = status === 429 || status >= 500;
  return error;
}

async function requestJson(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<unknown> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (signal.aborted) throw new DOMException("Run cancelled.", "AbortError");
    try {
      const response = await fetch(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
      });
      if (!response.ok) {
        const error = providerError(response.status);
        if (!error.retryable || attempt === 2) throw error;
        lastError = error;
      } else {
        return await response.json() as unknown;
      }
    } catch (error) {
      if (signal.aborted) throw new DOMException("Run cancelled.", "AbortError");
      if (error instanceof Error && "retryable" in error) {
        if (!(error as ProviderError).retryable || attempt === 2) throw error;
        lastError = error;
      } else if (error instanceof DOMException && error.name === "TimeoutError") {
        lastError = new Error("The AI provider request timed out.");
        if (attempt === 2) throw lastError;
      } else if (error instanceof TypeError) {
        lastError = new Error("Could not reach the AI provider. Check your connection.");
        if (attempt === 2) throw lastError;
      } else {
        throw error;
      }
    }
    await waitBeforeRetry(500 * (attempt + 1), signal);
  }
  throw lastError instanceof Error ? lastError : new Error("The provider request failed.");
}

export async function openAICompletion(
  options: ProviderOptions,
  messages: OpenAIMessage[],
): Promise<OpenAICompletion> {
  const response = await requestJson(
    "https://api.openai.com/v1/chat/completions",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: options.model,
        messages,
        tools: agentTools.map((tool) => ({
          type: "function",
          function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
        })),
        tool_choice: "auto",
        max_completion_tokens: 1400,
      }),
    },
    options.signal,
  );
  const message = isRecord(response) && Array.isArray(response.choices) && isRecord(response.choices[0])
    ? response.choices[0].message
    : undefined;
  if (!isOpenAIMessage(message)) throw new Error("The provider returned an invalid response. Retry your request.");
  return { message };
}

export async function anthropicCompletion(
  options: ProviderOptions,
  messages: Array<{ role: "user" | "assistant"; content: unknown }>,
): Promise<AnthropicCompletion> {
  const response = await requestJson(
    "https://api.anthropic.com/v1/messages",
    {
      method: "POST",
      headers: {
        "x-api-key": options.apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: options.model,
        max_tokens: 1400,
        system: systemPrompt,
        messages,
        tools: agentTools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          input_schema: tool.inputSchema,
        })),
      }),
    },
    options.signal,
  );
  if (!isRecord(response) || !Array.isArray(response.content) || !response.content.every((block) =>
    isRecord(block) &&
    typeof block.type === "string" &&
    (block.text === undefined || typeof block.text === "string") &&
    (block.id === undefined || typeof block.id === "string") &&
    (block.name === undefined || typeof block.name === "string"),
  )) {
    throw new Error("The provider returned an empty response. Retry your request.");
  }
  const stopReason = response.stop_reason;
  return {
    content: response.content as AnthropicBlock[],
    stop_reason: typeof stopReason === "string" ? stopReason : null,
  };
}

type TextDeltaHandler = (delta: string) => Promise<void>;
type SseDataHandler = (data: string) => Promise<void>;

interface EventStreamResponse {
  response: Response;
  timeoutSignal: AbortSignal;
}

async function requestEventStream(
  url: string,
  init: RequestInit,
  signal: AbortSignal,
): Promise<EventStreamResponse> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (signal.aborted) throw new DOMException("Run cancelled.", "AbortError");
    const timeoutSignal = AbortSignal.timeout(90_000);
    try {
      const response = await fetch(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.any([signal, timeoutSignal]),
      });
      if (response.ok) {
        if (!response.body) throw new Error("The provider did not return a readable response stream.");
        return { response, timeoutSignal };
      }
      const error = providerError(response.status);
      if (!error.retryable || attempt === 2) throw error;
      lastError = error;
    } catch (error) {
      if (signal.aborted) throw new DOMException("Run cancelled.", "AbortError");
      if (error instanceof Error && "retryable" in error) {
        if (!(error as ProviderError).retryable || attempt === 2) throw error;
        lastError = error;
      } else if (error instanceof DOMException && error.name === "TimeoutError") {
        lastError = new Error("The AI provider request timed out.");
        if (attempt === 2) throw lastError;
      } else if (error instanceof TypeError) {
        lastError = new Error("Could not reach the AI provider. Check your connection.");
        if (attempt === 2) throw lastError;
      } else {
        throw error;
      }
    }
    await waitBeforeRetry(500 * (attempt + 1), signal);
  }
  throw lastError instanceof Error ? lastError : new Error("The provider request failed.");
}

async function consumeSse(
  response: Response,
  signal: AbortSignal,
  timeoutSignal: AbortSignal,
  onData: SseDataHandler,
): Promise<void> {
  if (!response.body) throw new Error("The provider did not return a readable response stream.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];

  const dispatch = async (): Promise<void> => {
    if (!dataLines.length) return;
    const data = dataLines.join("\n");
    dataLines = [];
    await onData(data);
  };
  const consumeLine = async (line: string): Promise<void> => {
    if (line === "") {
      await dispatch();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) await consumeLine(line);
    }
    buffer += decoder.decode();
    if (buffer) await consumeLine(buffer);
    await dispatch();
  } catch (error) {
    if (signal.aborted) throw new DOMException("Run cancelled.", "AbortError");
    if (timeoutSignal.aborted) throw new Error("The AI provider request timed out. Retry in a moment.");
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function providerToolsForOpenAI(): Array<{ type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }> {
  return agentTools.map((tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
  }));
}

function providerToolsForAnthropic(): Array<{ name: string; description: string; input_schema: Record<string, unknown> }> {
  return agentTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  }));
}

export async function openAIStream(
  options: ProviderOptions,
  messages: OpenAIMessage[],
  onTextDelta: TextDeltaHandler,
): Promise<OpenAICompletion> {
  const { response, timeoutSignal } = await requestEventStream(
    "https://api.openai.com/v1/chat/completions",
    {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: options.model,
        messages,
        tools: providerToolsForOpenAI(),
        tool_choice: "auto",
        max_completion_tokens: 1400,
        stream: true,
      }),
    },
    options.signal,
  );
  let content = "";
  const toolCalls = new Map<number, OpenAIToolCall>();
  await consumeSse(response, options.signal, timeoutSignal, async (data) => {
    if (data === "[DONE]") return;
    let payload: unknown;
    try {
      payload = JSON.parse(data) as unknown;
    } catch {
      throw new Error("The provider returned an invalid streaming response.");
    }
    if (!isRecord(payload)) return;
    if (payload.error !== undefined) throw new Error("The provider stream returned an error. Retry your request.");
    if (!Array.isArray(payload.choices) || !isRecord(payload.choices[0])) return;
    const delta = payload.choices[0].delta;
    if (!isRecord(delta)) return;
    if (typeof delta.content === "string") {
      content += delta.content;
      await onTextDelta(delta.content);
    }
    if (!Array.isArray(delta.tool_calls)) return;
    for (const item of delta.tool_calls) {
      if (!isRecord(item) || typeof item.index !== "number") continue;
      const toolCall = toolCalls.get(item.index) ?? {
        id: "",
        function: { name: "", arguments: "" },
      };
      if (typeof item.id === "string") toolCall.id = item.id;
      if (isRecord(item.function)) {
        if (typeof item.function.name === "string") toolCall.function.name += item.function.name;
        if (typeof item.function.arguments === "string") toolCall.function.arguments += item.function.arguments;
      }
      toolCalls.set(item.index, toolCall);
    }
  });
  const calls = [...toolCalls.entries()].sort(([left], [right]) => left - right).map(([, call]) => call);
  if (calls.some((call) => !call.id || !call.function.name)) {
    throw new Error("The provider returned an invalid tool call. Retry your request.");
  }
  return {
    message: {
      role: "assistant",
      content: content || null,
      ...(calls.length ? { tool_calls: calls } : {}),
    },
  };
}

export async function anthropicStream(
  options: ProviderOptions,
  messages: Array<{ role: "user" | "assistant"; content: unknown }>,
  onTextDelta: TextDeltaHandler,
): Promise<AnthropicCompletion> {
  const { response, timeoutSignal } = await requestEventStream(
    "https://api.anthropic.com/v1/messages",
    {
      method: "POST",
      headers: {
        "x-api-key": options.apiKey,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: options.model,
        max_tokens: 1400,
        system: systemPrompt,
        messages,
        tools: providerToolsForAnthropic(),
        stream: true,
      }),
    },
    options.signal,
  );
  const blocks = new Map<number, AnthropicBlock>();
  const partialToolInputs = new Map<number, string>();
  let stopReason: string | null = null;
  await consumeSse(response, options.signal, timeoutSignal, async (data) => {
    let event: unknown;
    try {
      event = JSON.parse(data) as unknown;
    } catch {
      throw new Error("The provider returned an invalid streaming response.");
    }
    if (!isRecord(event) || typeof event.type !== "string") return;
    if (event.type === "error") throw new Error("The provider stream returned an error. Retry your request.");
    if (event.type === "message_delta" && isRecord(event.delta) && typeof event.delta.stop_reason === "string") {
      stopReason = event.delta.stop_reason;
      return;
    }
    if (typeof event.index !== "number") return;
    if (event.type === "content_block_start" && isRecord(event.content_block)) {
      const source = event.content_block;
      if (source.type === "text") blocks.set(event.index, { type: "text", text: typeof source.text === "string" ? source.text : "" });
      if (source.type === "tool_use") {
        blocks.set(event.index, {
          type: "tool_use",
          id: typeof source.id === "string" ? source.id : undefined,
          name: typeof source.name === "string" ? source.name : undefined,
          input: isRecord(source.input) ? source.input : {},
        });
        partialToolInputs.set(event.index, "");
      }
      return;
    }
    if (event.type !== "content_block_delta" || !isRecord(event.delta)) return;
    const delta = event.delta;
    if (delta.type === "text_delta" && typeof delta.text === "string") {
      const block = blocks.get(event.index);
      if (block?.type === "text") block.text = `${block.text ?? ""}${delta.text}`;
      await onTextDelta(delta.text);
    } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
      partialToolInputs.set(event.index, `${partialToolInputs.get(event.index) ?? ""}${delta.partial_json}`);
    }
  });

  for (const [index, rawInput] of partialToolInputs) {
    if (!rawInput) continue;
    try {
      const input: unknown = JSON.parse(rawInput);
      if (!isRecord(input)) throw new Error("Expected an object");
      const block = blocks.get(index);
      if (block?.type === "tool_use") block.input = input;
    } catch {
      throw new Error("The provider returned an invalid tool call. Retry your request.");
    }
  }
  return { content: [...blocks.values()], stop_reason: stopReason };
}

export async function testProviderConnection(
  provider: ProviderId,
  apiKey: string,
  signal: AbortSignal = AbortSignal.timeout(15_000),
): Promise<void> {
  const isOpenAI = provider === "openai";
  const response = await fetch(
    isOpenAI ? "https://api.openai.com/v1/models" : "https://api.anthropic.com/v1/models?limit=1",
    {
      method: "GET",
      headers: isOpenAI
        ? { authorization: `Bearer ${apiKey}` }
        : { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    },
  );
  if (!response.ok) throw providerError(response.status);
  const payload: unknown = await response.json();
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    throw new Error("The provider returned an invalid connection check response.");
  }
}
