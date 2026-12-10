import "dotenv/config";
import express, { type Request, type Response } from "express";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentRun, ProviderId, RunEvent, RunStatus } from "../shared/types.js";
import { executeRun } from "./agent.js";
import { testProviderConnection } from "./providers.js";
import {
  addTaskAttachment,
  archiveTask,
  addMessage,
  createRun,
  createTask,
  deleteTask,
  getAttachmentContexts,
  getTask,
  initializeStore,
  listTasks,
  MAX_ATTACHMENT_BYTES,
  MAX_RUN_ATTACHMENTS,
  MAX_RUN_ATTACHMENT_CONTEXT_BYTES,
  MAX_TASK_ATTACHMENT_BYTES,
  renameTask,
  removeTaskAttachment,
} from "./store.js";

const app = express();
const port = Number(process.env.PORT) || 3001;
const activeRuns = new Map<string, {
  controller: AbortController;
  listeners: Set<(event: RunEvent) => void>;
  endListeners: Set<() => void>;
  done: boolean;
}>();
const terminalStatuses = new Set<RunStatus>(["completed", "failed", "cancelled"]);

app.disable("x-powered-by");
app.use((_, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  next();
});
app.use(express.json({ limit: "32kb" }));
app.use("/api", (req, res, next) => {
  const origin = req.get("origin");
  if (!origin) return next();
  const allowedOrigins = new Set([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    "http://127.0.0.1:5173",
    "http://localhost:5173",
  ]);
  if (!allowedOrigins.has(origin)) return sendError(res, 403, "Cross-origin requests are not allowed.");
  next();
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isProvider(value: unknown): value is ProviderId {
  return value === "openai" || value === "anthropic";
}

function sendError(res: Response, status: number, message: string): void {
  res.status(status).json({ error: message });
}

function findRun(runId: string): AgentRun | undefined {
  for (const task of listTasks()) {
    const run = task.runs.find((candidate) => candidate.id === runId);
    if (run) return run;
  }
  return undefined;
}

function publish(runId: string, event: RunEvent): void {
  const context = activeRuns.get(runId);
  if (!context) return;
  for (const listener of context.listeners) listener(event);
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true });
});

app.post("/api/providers/:provider/check", async (req, res) => {
  if (!isProvider(req.params.provider)) return sendError(res, 400, "Choose OpenAI or Anthropic.");
  if (!isRecord(req.body) || typeof req.body.apiKey !== "string" || req.body.apiKey.trim().length < 8 || req.body.apiKey.length > 2048) {
    return sendError(res, 400, "Enter a valid API key to check the connection.");
  }
  try {
    await testProviderConnection(req.params.provider, req.body.apiKey.trim());
    res.json({ ok: true, message: "Provider connection verified. This key is only held for this session." });
  } catch (error) {
    const message = error instanceof Error ? error.message : "The provider connection could not be verified.";
    sendError(res, 502, message);
  }
});

app.get("/api/tasks", (_req, res) => {
  res.json({ tasks: listTasks(_req.query.archived === "true") });
});

app.post("/api/tasks", async (req, res) => {
  if (!isRecord(req.body)) return sendError(res, 400, "A task title is required.");
  const title = typeof req.body.title === "string" ? req.body.title : "Untitled task";
  if (title.length > 100) return sendError(res, 400, "Task title must be 100 characters or fewer.");
  res.status(201).json({ task: await createTask(title) });
});

app.get("/api/tasks/:taskId", (req, res) => {
  const task = getTask(req.params.taskId);
  if (!task) return sendError(res, 404, "Task not found.");
  res.json({ task });
});

app.get("/api/tasks/:taskId/export", (req, res) => {
  const task = getTask(req.params.taskId);
  if (!task) return sendError(res, 404, "Task not found.");
  const files = getAttachmentContexts(task.id, task.attachments.map((attachment) => attachment.id)) ?? [];
  res.setHeader("Content-Disposition", `attachment; filename="manus-alive-task-${task.id}.json"`);
  res.json({
    task,
    files: files.map(({ taskId: _taskId, ...file }) => file),
  });
});

app.patch("/api/tasks/:taskId", async (req, res) => {
  if (!isRecord(req.body) || typeof req.body.title !== "string" || req.body.title.length > 100) {
    return sendError(res, 400, "Task title must be a string under 100 characters.");
  }
  const task = await renameTask(req.params.taskId, req.body.title);
  if (!task) return sendError(res, 404, "Task not found.");
  res.json({ task });
});

app.post("/api/tasks/:taskId/archive", async (req, res) => {
  const task = getTask(req.params.taskId);
  if (!task) return sendError(res, 404, "Task not found.");
  if (task.runs.some((run) => run.status === "running" || run.status === "queued")) {
    return sendError(res, 409, "Stop the active run before archiving this task.");
  }
  const archived = await archiveTask(task.id, true);
  if (!archived) return sendError(res, 409, "This task could not be archived.");
  res.json({ task: archived });
});

app.post("/api/tasks/:taskId/restore", async (req, res) => {
  const task = await archiveTask(req.params.taskId, false);
  if (!task) return sendError(res, 404, "Task not found.");
  res.json({ task });
});

app.delete("/api/tasks/:taskId", async (req, res) => {
  const task = getTask(req.params.taskId);
  if (!task) return sendError(res, 404, "Task not found.");
  if (task.runs.some((run) => run.status === "running" || run.status === "queued")) {
    return sendError(res, 409, "Stop the active run before deleting this task.");
  }
  await deleteTask(task.id);
  res.json({ ok: true });
});

app.post(
  "/api/tasks/:taskId/attachments",
  express.raw({ type: "application/octet-stream", limit: MAX_ATTACHMENT_BYTES }),
  async (req, res) => {
    const task = getTask(req.params.taskId);
    if (!task) return sendError(res, 404, "Task not found.");
    if (task.archivedAt) return sendError(res, 409, "Restore this task before starting a new run.");
    if (!Buffer.isBuffer(req.body)) {
      return sendError(res, 400, "The file must be uploaded as raw binary text.");
    }
    if (req.body.length === 0) {
      return sendError(res, 400, "Select a non-empty text file.");
    }
    if (typeof req.query.name !== "string") return sendError(res, 400, "A file name is required.");

    const name = path.basename(req.query.name.replaceAll("\\", "/"))
      .replace(/[\u0000-\u001f\u007f]/g, "")
      .trim()
      .slice(0, 128);
    const mediaTypes: Record<string, string> = {
      ".txt": "text/plain",
      ".md": "text/markdown",
      ".csv": "text/csv",
      ".json": "application/json",
    };
    const mediaType = mediaTypes[path.extname(name).toLowerCase()];
    if (!name || !mediaType) {
      return sendError(res, 415, "Choose a .txt, .md, .csv, or .json file.");
    }
    if (task.attachments.length >= 8) return sendError(res, 413, "A task can contain at most 8 selected files.");
    const taskFileSize = task.attachments.reduce((total, attachment) => total + attachment.size, 0);
    if (taskFileSize + req.body.length > MAX_TASK_ATTACHMENT_BYTES) {
      return sendError(res, 413, "Selected files for a task cannot exceed 1 MB in total.");
    }

    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(req.body);
    } catch {
      return sendError(res, 400, "The selected file must contain valid UTF-8 text.");
    }
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(content)) {
      return sendError(res, 400, "The selected file contains unsupported control characters.");
    }

    const attachment = await addTaskAttachment(task.id, name, mediaType, content);
    if (!attachment) return sendError(res, 404, "Task not found.");
    res.status(201).json({ attachment });
  },
);

app.delete("/api/tasks/:taskId/attachments/:attachmentId", async (req, res) => {
  if (!await removeTaskAttachment(req.params.taskId, req.params.attachmentId)) {
    return sendError(res, 404, "Selected file not found.");
  }
  res.json({ ok: true });
});

app.post("/api/tasks/:taskId/runs", async (req, res) => {
  const task = getTask(req.params.taskId);
  if (!task) return sendError(res, 404, "Task not found.");
  if (task.runs.some((run) => run.status === "running" || run.status === "queued")) {
    return sendError(res, 409, "This task already has a run in progress.");
  }
  if (!isRecord(req.body)) return sendError(res, 400, "A run request is required.");
  const { prompt, provider, model, apiKey } = req.body;
  if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 12_000) {
    return sendError(res, 400, "Prompt must contain 1–12,000 characters.");
  }
  if (
    !isProvider(provider) ||
    typeof model !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/.test(model)
  ) {
    return sendError(res, 400, "Choose a provider and enter a valid model identifier.");
  }
  if (typeof apiKey !== "string" || apiKey.trim().length < 8 || apiKey.length > 2048) {
    return sendError(res, 400, "Enter a valid API key to start this run.");
  }
  const attachmentIds = req.body.attachmentIds === undefined ? [] : req.body.attachmentIds;
  if (
    !Array.isArray(attachmentIds) ||
    attachmentIds.length > MAX_RUN_ATTACHMENTS ||
    attachmentIds.some((id) => typeof id !== "string") ||
    new Set(attachmentIds).size !== attachmentIds.length
  ) {
    return sendError(res, 400, `Select up to ${MAX_RUN_ATTACHMENTS} different files for a run.`);
  }
  const attachmentContexts = getAttachmentContexts(task.id, attachmentIds);
  if (!attachmentContexts) return sendError(res, 400, "One or more selected files do not belong to this task.");
  if (attachmentContexts.reduce((total, attachment) => total + attachment.size, 0) > MAX_RUN_ATTACHMENT_CONTEXT_BYTES) {
    return sendError(res, 413, "Selected files for one run cannot exceed 400 KB.");
  }
  const attachments = attachmentContexts.map((attachment) => ({
    id: attachment.id,
    name: attachment.name,
    mediaType: attachment.mediaType,
    size: attachment.size,
    createdAt: attachment.createdAt,
  }));

  await addMessage(task.id, "user", prompt.trim(), undefined, attachments);
  const run = await createRun(task.id, provider, model, prompt.trim(), attachments);
  if (!run) return sendError(res, 404, "Task not found.");
  const context = {
    controller: new AbortController(),
    listeners: new Set<(event: RunEvent) => void>(),
    endListeners: new Set<() => void>(),
    done: false,
  };
  activeRuns.set(run.id, context);

  res.status(202).json({ run });
  setImmediate(() => {
    void executeRun(task.id, run, provider, model, apiKey, attachmentContexts, context.controller.signal, (event) => {
      publish(run.id, event);
    }).catch(() => {
      console.error("Agent run could not persist its final state.");
    }).finally(() => {
      context.done = true;
      for (const end of context.endListeners) end();
      context.endListeners.clear();
      context.listeners.clear();
      activeRuns.delete(run.id);
    });
  });
});

app.get("/api/runs/:runId/events", (req, res) => {
  const run = findRun(req.params.runId);
  if (!run) return sendError(res, 404, "Run not found.");
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();
  const parsedLastId = Number(req.header("Last-Event-ID") ?? req.query.after ?? 0);
  let deliveredId = Number.isSafeInteger(parsedLastId) && parsedLastId > 0 ? parsedLastId : 0;
  const send = (event: RunEvent): void => {
    if (event.id <= deliveredId || res.writableEnded) return;
    deliveredId = event.id;
    res.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
  };
  const context = activeRuns.get(run.id);
  context?.listeners.add(send);
  const end = (): void => { res.end(); };
  context?.endListeners.add(end);
  for (const event of run.events) send(event);
  if (!context || context.done || terminalStatuses.has(run.status)) {
    context?.listeners.delete(send);
    context?.endListeners.delete(end);
    res.end();
    return;
  }
  res.on("close", () => {
    context.listeners.delete(send);
    context.endListeners.delete(end);
  });
});

app.post("/api/runs/:runId/cancel", (req, res) => {
  const run = findRun(req.params.runId);
  if (!run) return sendError(res, 404, "Run not found.");
  if (terminalStatuses.has(run.status)) return res.json({ run, cancelled: false });
  const context = activeRuns.get(run.id);
  if (!context) return sendError(res, 409, "This run is no longer active. Refresh the task to see its status.");
  context.controller.abort();
  res.status(202).json({ cancelled: true });
});

const webOutput = path.resolve(process.cwd(), "dist");
if (existsSync(webOutput)) {
  app.use(express.static(webOutput, { index: false }));
  app.get(/.*/, (_req, res) => res.sendFile(path.join(webOutput, "index.html")));
}

app.use((error: unknown, _req: Request, res: Response, _next: express.NextFunction) => {
  if (error instanceof SyntaxError) return sendError(res, 400, "Request body must be valid JSON.");
  if (isRecord(error) && error.status === 413) return sendError(res, 413, "Request body is too large.");
  console.error("Request failed:", error instanceof Error ? error.message : "unknown error");
  sendError(res, 500, "The request could not be completed. Try again.");
});

export { app };

await initializeStore();
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  app.listen(port, "127.0.0.1", () => {
    console.log(`Manus Alive API ready at http://127.0.0.1:${port}`);
  });
}
