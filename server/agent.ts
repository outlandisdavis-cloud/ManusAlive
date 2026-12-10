import type { AgentRun, Message, ProviderId, Task } from "../shared/types.js";
import {
  addRunEvent,
  appendAssistantDelta,
  finalizeAssistantMessage,
  getTask,
  setRunStatus,
  type StoredAttachment,
} from "./store.js";
import {
  anthropicStream,
  openAIStream,
  type AnthropicBlock,
  type OpenAIMessage,
  type ProviderOptions,
} from "./providers.js";
import { executeTool, parseToolArguments } from "./tools.js";
import { systemPrompt } from "./prompt.js";

export const MAX_AGENT_STEPS = 8;
const MAX_TOOL_CALLS = 12;

function latestHistory(task: Task): Message[] {
  return task.messages;
}

function createDeltaWriter(
  taskId: string,
  run: AgentRun,
  emit: (event: Awaited<ReturnType<typeof addRunEvent>>) => void,
): { push: (delta: string) => Promise<void>; flush: () => Promise<void> } {
  let pending = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writeQueue = Promise.resolve();
  let failure: unknown;

  const flush = async (): Promise<void> => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    if (pending) {
      const delta = pending;
      pending = "";
      writeQueue = writeQueue.then(async () => emit(await appendAssistantDelta(taskId, run.id, delta)));
    }
    await writeQueue;
    if (failure) throw failure;
  };
  const push = async (delta: string): Promise<void> => {
    if (failure) throw failure;
    pending += delta;
    if (pending.length >= 128) {
      await flush();
    } else if (!timer) {
      timer = setTimeout(() => {
        timer = undefined;
        void flush().catch((error: unknown) => { failure = error; });
      }, 120);
    }
  };
  return { push, flush };
}

async function runTool(
  toolName: string,
  args: Record<string, unknown>,
  taskId: string,
  run: AgentRun,
  signal: AbortSignal,
  notify: (event: Awaited<ReturnType<typeof addRunEvent>>) => void,
): Promise<string> {
  await addRunEvent(run, "tool", `Using ${toolName.replaceAll("_", " ")}…`, toolName).then(notify);
  try {
    const result = await executeTool(toolName, args, taskId, signal);
    await addRunEvent(run, "tool", result, toolName).then(notify);
    return result;
  } catch (error) {
    if (signal.aborted) throw error;
    const message = error instanceof Error ? error.message : "The tool could not complete this action.";
    await addRunEvent(run, "error", `${toolName.replaceAll("_", " ")}: ${message}`, toolName).then(notify);
    return `Tool error: ${message}`;
  }
}

async function complete(
  taskId: string,
  run: AgentRun,
  provider: ProviderId,
  model: string,
  apiKey: string,
  attachments: StoredAttachment[],
  signal: AbortSignal,
  emit: (event: Awaited<ReturnType<typeof addRunEvent>>) => void,
): Promise<void> {
  const options: ProviderOptions = { provider, model, apiKey, signal };
  const streamText = createDeltaWriter(taskId, run, emit);
  let toolCalls = 0;
  await setRunStatus(run, "running");
  await addRunEvent(run, "status", "Starting your task").then(emit);

  if (provider === "openai") {
    const history = latestHistory(getTask(taskId)!);
    const latestMessage = history.at(-1);
    const fileContext = attachments.map((attachment) =>
      `[Selected file ${JSON.stringify(attachment.name)} begins]\n${attachment.content}\n[Selected file ends]`,
    ).join("\n\n");
    const messages: OpenAIMessage[] = [
      { role: "system", content: systemPrompt },
      ...history.map((message) => ({
        role: message.role,
        content: message.content + (message.id === latestMessage?.id && message.role === "user" && fileContext
          ? `\n\n${fileContext}`
          : ""),
      })),
    ];
    for (let step = 0; step < MAX_AGENT_STEPS; step += 1) {
      if (signal.aborted) throw new DOMException("Run cancelled.", "AbortError");
      await addRunEvent(run, "status", step === 0 ? "Thinking through your request" : "Working through the next step").then(emit);
      const { message } = await openAIStream(options, messages, streamText.push);
      await streamText.flush();
      messages.push(message);
      const calls = message.tool_calls ?? [];
      if (calls.length === 0) {
        await finishWithAnswer(taskId, run, message.content?.trim() || "I couldn't produce a response. Please try again.", emit);
        return;
      }
      for (const call of calls) {
        toolCalls += 1;
        if (toolCalls > MAX_TOOL_CALLS) break;
        let result: string;
        try {
          result = await runTool(
            call.function.name,
            parseToolArguments(call.function.arguments),
            taskId,
            run,
            signal,
            emit,
          );
        } catch (error) {
          if (signal.aborted) throw error;
          result = error instanceof Error ? `Tool error: ${error.message}` : "Tool error: invalid arguments.";
          await addRunEvent(run, "error", result, call.function.name).then(emit);
        }
        messages.push({ role: "tool", tool_call_id: call.id, content: result });
      }
      if (toolCalls >= MAX_TOOL_CALLS) break;
    }
  } else {
    const history = latestHistory(getTask(taskId)!);
    const latestMessage = history.at(-1);
    const fileContext = attachments.map((attachment) =>
      `[Selected file ${JSON.stringify(attachment.name)} begins]\n${attachment.content}\n[Selected file ends]`,
    ).join("\n\n");
    const messages: Array<{ role: "user" | "assistant"; content: unknown }> = history.map((message) => ({
      role: message.role,
      content: message.content + (message.id === latestMessage?.id && message.role === "user" && fileContext
        ? `\n\n${fileContext}`
        : ""),
    }));
    for (let step = 0; step < MAX_AGENT_STEPS; step += 1) {
      if (signal.aborted) throw new DOMException("Run cancelled.", "AbortError");
      await addRunEvent(run, "status", step === 0 ? "Thinking through your request" : "Working through the next step").then(emit);
      const response = await anthropicStream(options, messages, streamText.push);
      await streamText.flush();
      const toolBlocks = response.content.filter((block) => block.type === "tool_use");
      const text = response.content
        .filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => block.text)
        .join("\n")
        .trim();
      if (toolBlocks.length === 0) {
        await finishWithAnswer(taskId, run, text || "I couldn't produce a response. Please try again.", emit);
        return;
      }
      messages.push({ role: "assistant", content: response.content });
      const results: Array<{ type: "tool_result"; tool_use_id: string; content: string }> = [];
      for (const block of toolBlocks) {
        toolCalls += 1;
        if (toolCalls > MAX_TOOL_CALLS) break;
        const result = await runAnthropicTool(block, taskId, run, signal, emit);
        results.push({ type: "tool_result", tool_use_id: block.id ?? "", content: result });
      }
      if (toolCalls >= MAX_TOOL_CALLS) break;
      messages.push({ role: "user", content: results });
    }
  }

  await finishWithAnswer(
    taskId,
    run,
    "I reached the safe tool-use limit for this run. Send a follow-up to continue from here.",
    emit,
  );
}

async function runAnthropicTool(
  block: AnthropicBlock,
  taskId: string,
  run: AgentRun,
  signal: AbortSignal,
  emit: (event: Awaited<ReturnType<typeof addRunEvent>>) => void,
): Promise<string> {
  if (typeof block.name !== "string" || !block.id) return "Tool error: missing tool name or call ID.";
  if (!block.input || typeof block.input !== "object" || Array.isArray(block.input)) {
    return "Tool error: arguments must be an object.";
  }
  return runTool(block.name, block.input as Record<string, unknown>, taskId, run, signal, emit);
}

async function finishWithAnswer(
  taskId: string,
  run: AgentRun,
  answer: string,
  emit: (event: Awaited<ReturnType<typeof addRunEvent>>) => void,
): Promise<void> {
  await finalizeAssistantMessage(taskId, run.id, answer);
  await addRunEvent(run, "assistant", answer).then(emit);
  await setRunStatus(run, "completed");
  await addRunEvent(run, "status", "Task complete").then(emit);
}

export async function executeRun(
  taskId: string,
  run: AgentRun,
  provider: ProviderId,
  model: string,
  apiKey: string,
  attachments: StoredAttachment[],
  signal: AbortSignal,
  emit: (event: Awaited<ReturnType<typeof addRunEvent>>) => void,
): Promise<void> {
  try {
    await complete(taskId, run, provider, model, apiKey, attachments, signal, emit);
  } catch (error) {
    if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) {
      await setRunStatus(run, "cancelled");
      await addRunEvent(run, "status", "Run cancelled").then(emit);
      return;
    }
    const message = error instanceof Error ? error.message : "The run failed unexpectedly.";
    await setRunStatus(run, "failed");
    await addRunEvent(run, "error", message).then(emit);
  }
}
