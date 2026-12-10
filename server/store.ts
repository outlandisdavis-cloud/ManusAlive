import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import type {
  AgentRun,
  AgentRun as Run,
  EventType,
  RunEvent,
  RunStatus,
  Task,
  TaskAttachment,
  ToolArtifact,
} from "../shared/types.js";

interface StoreState {
  tasks: Task[];
  attachments: StoredAttachment[];
}

export interface StoredAttachment extends TaskAttachment {
  taskId: string;
  content: string;
}

export const MAX_ATTACHMENT_BYTES = 256 * 1024;
export const MAX_TASK_ATTACHMENT_BYTES = 1024 * 1024;
export const MAX_RUN_ATTACHMENTS = 4;
export const MAX_RUN_ATTACHMENT_CONTEXT_BYTES = 400 * 1024;

const dataDirectory = path.resolve(process.env.MANUS_DATA_DIR || path.join(process.cwd(), ".data"));
const legacyStorePath = path.join(dataDirectory, "tasks.json");
const databasePath = path.join(dataDirectory, "tasks.sqlite");
let state: StoreState = { tasks: [], attachments: [] };
let writeQueue: Promise<void> = Promise.resolve();
let database: DatabaseSync | undefined;

export async function initializeStore(): Promise<void> {
  await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
  await chmod(dataDirectory, 0o700);
  database = new DatabaseSync(databasePath);
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS workspace_state (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  await chmod(databasePath, 0o600);
  const savedRow = database.prepare("SELECT payload FROM workspace_state WHERE singleton = 1").get() as
    | { payload: string }
    | undefined;
  if (savedRow) {
    try {
      const saved = JSON.parse(savedRow.payload) as Partial<StoreState>;
      state = {
        tasks: Array.isArray(saved.tasks) ? saved.tasks : [],
        attachments: Array.isArray(saved.attachments) ? saved.attachments : [],
      };
    } catch {
      throw new Error("Could not read the task database. Check MANUS_DATA_DIR and its permissions.");
    }
  } else {
    try {
      const saved = JSON.parse(await readFile(legacyStorePath, "utf8")) as Partial<StoreState>;
      state = {
        tasks: Array.isArray(saved.tasks) ? saved.tasks : [],
        attachments: Array.isArray(saved.attachments) ? saved.attachments : [],
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error("Could not read the task store. Check MANUS_DATA_DIR and its permissions.");
      }
    }
  }

  let recovered = false;
  for (const task of state.tasks) {
    task.artifacts ??= [];
    task.attachments ??= [];
    for (const run of task.runs) {
      run.attachments ??= [];
      if (run.status === "running" || run.status === "queued") {
        run.status = "failed";
        run.updatedAt = new Date().toISOString();
        run.events.push({
          id: run.events.length + 1,
          type: "error",
          content: "This run was interrupted when the server stopped. Retry it to continue.",
          createdAt: run.updatedAt,
        });
        recovered = true;
      }
    }
  }
  if (!savedRow || recovered) await persist();
}

function persist(): Promise<void> {
  const snapshot = JSON.stringify(state);
  const nextWrite = writeQueue.catch(() => undefined).then(() => {
    if (!database) throw new Error("The task database has not been initialized.");
    database.prepare(`
      INSERT INTO workspace_state (singleton, payload, updated_at) VALUES (1, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at
    `).run(snapshot, new Date().toISOString());
  });
  writeQueue = nextWrite;
  return nextWrite;
}

export function listTasks(archived = false): Task[] {
  return state.tasks
    .filter((task) => Boolean(task.archivedAt) === archived)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function getTask(taskId: string): Task | undefined {
  return state.tasks.find((task) => task.id === taskId);
}

export async function createTask(title: string): Promise<Task> {
  const now = new Date().toISOString();
  const task: Task = {
    id: randomUUID(),
    title: title.trim().slice(0, 100) || "Untitled task",
    createdAt: now,
    updatedAt: now,
    messages: [],
    runs: [],
    artifacts: [],
    attachments: [],
  };
  state.tasks.push(task);
  await persist();
  return task;
}

export async function renameTask(taskId: string, title: string): Promise<Task | undefined> {
  const task = getTask(taskId);
  if (!task) return undefined;
  task.title = title.trim().slice(0, 100) || task.title;
  task.updatedAt = new Date().toISOString();
  await persist();
  return task;
}

export async function archiveTask(taskId: string, archived: boolean): Promise<Task | undefined> {
  const task = getTask(taskId);
  if (!task || task.runs.some((run) => run.status === "running" || run.status === "queued")) return undefined;
  if (archived) task.archivedAt = new Date().toISOString();
  else delete task.archivedAt;
  task.updatedAt = new Date().toISOString();
  await persist();
  return task;
}

export async function deleteTask(taskId: string): Promise<boolean> {
  const index = state.tasks.findIndex((task) => task.id === taskId);
  if (index < 0) return false;
  state.tasks.splice(index, 1);
  state.attachments = state.attachments.filter((attachment) => attachment.taskId !== taskId);
  await persist();
  return true;
}

export async function addMessage(
  taskId: string,
  role: "user" | "assistant",
  content: string,
  runId?: string,
  attachments?: TaskAttachment[],
): Promise<Task | undefined> {
  const task = getTask(taskId);
  if (!task) return undefined;
  task.messages.push({
    id: randomUUID(),
    role,
    content,
    createdAt: new Date().toISOString(),
    ...(runId ? { runId } : {}),
    ...(attachments?.length ? { attachments } : {}),
  });
  task.updatedAt = new Date().toISOString();
  await persist();
  return task;
}

export async function appendAssistantDelta(taskId: string, runId: string, delta: string): Promise<RunEvent> {
  const task = getTask(taskId);
  const run = task?.runs.find((candidate) => candidate.id === runId);
  if (!task || !run) throw new Error("The task run no longer exists.");
  const createdAt = new Date().toISOString();
  const event: RunEvent = {
    id: run.events.length + 1,
    type: "delta",
    content: delta,
    createdAt,
  };
  run.events.push(event);
  const draft = task.messages.find((message) => message.runId === runId && message.role === "assistant");
  if (draft) {
    draft.content += delta;
    draft.isPartial = true;
  } else {
    task.messages.push({
      id: randomUUID(),
      role: "assistant",
      content: delta,
      createdAt,
      runId,
      isPartial: true,
    });
  }
  run.updatedAt = createdAt;
  task.updatedAt = createdAt;
  await persist();
  return event;
}

export async function finalizeAssistantMessage(taskId: string, runId: string, content: string): Promise<void> {
  const task = getTask(taskId);
  if (!task) throw new Error("The task no longer exists.");
  const message = task.messages.find((candidate) => candidate.runId === runId && candidate.role === "assistant");
  if (message) {
    message.content = content;
    message.isPartial = false;
  } else {
    task.messages.push({
      id: randomUUID(),
      role: "assistant",
      content,
      createdAt: new Date().toISOString(),
      runId,
    });
  }
  task.updatedAt = new Date().toISOString();
  await persist();
}

export async function createRun(
  taskId: string,
  provider: Run["provider"],
  model: string,
  prompt: string,
  attachments: TaskAttachment[] = [],
): Promise<AgentRun | undefined> {
  const task = getTask(taskId);
  if (!task) return undefined;
  const now = new Date().toISOString();
  const run: AgentRun = {
    id: randomUUID(),
    taskId,
    status: "queued",
    provider,
    model,
    prompt,
    createdAt: now,
    updatedAt: now,
    events: [],
    attachments,
  };
  task.runs.push(run);
  task.updatedAt = now;
  await persist();
  return run;
}

export async function addRunEvent(
  run: Run,
  type: EventType,
  content: string,
  toolName?: string,
): Promise<RunEvent> {
  const event: RunEvent = {
    id: run.events.length + 1,
    type,
    content,
    createdAt: new Date().toISOString(),
    ...(toolName ? { toolName } : {}),
  };
  run.events.push(event);
  run.updatedAt = event.createdAt;
  const task = getTask(run.taskId);
  if (task) task.updatedAt = event.createdAt;
  await persist();
  return event;
}

export async function setRunStatus(run: Run, status: RunStatus): Promise<void> {
  run.status = status;
  run.updatedAt = new Date().toISOString();
  const task = getTask(run.taskId);
  if (task) task.updatedAt = run.updatedAt;
  await persist();
}

export async function addTaskAttachment(
  taskId: string,
  name: string,
  mediaType: string,
  content: string,
): Promise<TaskAttachment | undefined> {
  const task = getTask(taskId);
  if (!task) return undefined;
  const size = Buffer.byteLength(content, "utf8");
  if (size > MAX_ATTACHMENT_BYTES) throw new Error("Each selected file must be 256 KB or smaller.");
  if (task.attachments.length >= 8) throw new Error("A task can contain at most 8 selected files.");
  const taskSize = state.attachments
    .filter((attachment) => attachment.taskId === taskId)
    .reduce((total, attachment) => total + attachment.size, 0);
  if (taskSize + size > MAX_TASK_ATTACHMENT_BYTES) throw new Error("Selected files for a task cannot exceed 1 MB in total.");

  const metadata: TaskAttachment = {
    id: randomUUID(),
    name,
    mediaType,
    size,
    createdAt: new Date().toISOString(),
  };
  state.attachments.push({ ...metadata, taskId, content });
  task.attachments.push(metadata);
  task.updatedAt = metadata.createdAt;
  await persist();
  return metadata;
}

export function getAttachmentContexts(taskId: string, ids: string[]): StoredAttachment[] | undefined {
  const attachments: StoredAttachment[] = [];
  for (const id of ids) {
    const attachment = state.attachments.find((candidate) => candidate.taskId === taskId && candidate.id === id);
    if (!attachment) return undefined;
    attachments.push(attachment);
  }
  return attachments;
}

export async function removeTaskAttachment(taskId: string, attachmentId: string): Promise<boolean> {
  const task = getTask(taskId);
  if (!task) return false;
  const index = task.attachments.findIndex((attachment) => attachment.id === attachmentId);
  if (index < 0) return false;
  task.attachments.splice(index, 1);
  state.attachments = state.attachments.filter((attachment) =>
    attachment.taskId !== taskId || attachment.id !== attachmentId,
  );
  task.updatedAt = new Date().toISOString();
  await persist();
  return true;
}

export async function saveArtifact(
  taskId: string,
  title: string,
  content: string,
): Promise<ToolArtifact | undefined> {
  const task = getTask(taskId);
  if (!task) return undefined;
  const artifact: ToolArtifact = {
    id: randomUUID(),
    title: title.trim().slice(0, 100),
    content: content.slice(0, 20_000),
    createdAt: new Date().toISOString(),
  };
  task.artifacts.push(artifact);
  task.updatedAt = artifact.createdAt;
  await persist();
  return artifact;
}
