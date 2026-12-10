import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  CircleHelp,
  Clock3,
  FileText,
  FolderOpen,
  LoaderCircle,
  LockKeyhole,
  MoreHorizontal,
  MessageSquareText,
  Paperclip,
  Plus,
  ShieldCheck,
  Sparkles,
  StopCircle,
  Trash2,
  X,
} from "lucide-react";
import type { AgentRun, ProviderId, RunEvent, Task, TaskAttachment } from "../shared/types.js";
import { models } from "../shared/models.js";

const API_BASE = "/api";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  const payload = await response.json() as T & { error?: string };
  if (!response.ok) throw new Error(payload.error || `Request failed (${response.status}).`);
  return payload;
}

function updateTask(tasks: Task[], taskId: string, update: (task: Task) => Task): Task[] {
  return tasks.map((task) => task.id === taskId ? update(task) : task)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function relativeDate(value: string): string {
  const date = new Date(value);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) {
    return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "Yesterday";
  return date.toLocaleDateString([], { month: "short", day: "numeric" });
}

function statusLabel(status: AgentRun["status"]): string {
  switch (status) {
    case "queued": return "Queued";
    case "running": return "In progress";
    case "completed": return "Completed";
    case "failed": return "Needs attention";
    case "cancelled": return "Stopped";
  }
}

function App() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [provider, setProvider] = useState<ProviderId>("openai");
  const [model, setModel] = useState(models.openai[0]);
  const [apiKey, setApiKey] = useState("");
  const [keyVisible, setKeyVisible] = useState(false);
  const [checkingKey, setCheckingKey] = useState(false);
  const [keyStatus, setKeyStatus] = useState<{ ok: boolean; message: string } | null>(null);
  const [prompt, setPrompt] = useState("");
  const [starting, setStarting] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [showKeyHelp, setShowKeyHelp] = useState(false);
  const [mobileTasksOpen, setMobileTasksOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [selectedAttachmentIds, setSelectedAttachmentIds] = useState<string[]>([]);
  const [uploadingFiles, setUploadingFiles] = useState(false);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);

  const selectedTask = tasks.find((task) => task.id === selectedId) ?? null;
  const activeRun = selectedTask?.runs.find((run) => run.status === "running" || run.status === "queued") ?? null;
  const latestRun = selectedTask?.runs.at(-1) ?? null;

  const recentTasks = useMemo(() => tasks, [tasks]);

  const loadTasks = async (keepSelection = true, archived = showArchived): Promise<Task[]> => {
    const response = await request<{ tasks: Task[] }>(`/tasks${archived ? "?archived=true" : ""}`);
    setTasks(response.tasks);
    if (!keepSelection || !selectedId || !response.tasks.some((task) => task.id === selectedId)) {
      setSelectedId(response.tasks[0]?.id ?? null);
    }
    return response.tasks;
  };

  const loadTask = async (taskId: string): Promise<Task | undefined> => {
    const response = await request<{ task: Task }>(`/tasks/${taskId}`);
    setTasks((current) => updateTask(current, taskId, () => response.task));
    return response.task;
  };

  useEffect(() => {
    void loadTasks(false)
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : "Could not load your workspace."))
      .finally(() => setBusy(false));
  }, []);

  useEffect(() => {
    if (!activeRun || !selectedTask) return;
    const runId = activeRun.id;
    const taskId = selectedTask.id;
    const stream = new EventSource(`${API_BASE}/runs/${runId}/events`);
    stream.onmessage = (message) => {
      let event: RunEvent;
      try {
        event = JSON.parse(message.data) as RunEvent;
      } catch {
        return;
      }
      setTasks((current) => updateTask(current, taskId, (task) => {
        const run = task.runs.find((candidate) => candidate.id === runId);
        if (!run || run.events.some((existing) => existing.id === event.id)) return task;
        const nextRun = { ...run, events: [...run.events, event] };
        const nextTask = {
          ...task,
          updatedAt: event.createdAt,
          runs: task.runs.map((candidate) => candidate.id === runId ? nextRun : candidate),
        };
        if (event.type === "delta" || event.type === "assistant") {
          const existingMessage = task.messages.find((item) => item.runId === runId && item.role === "assistant");
          const finalContent = event.type === "assistant";
          nextTask.messages = existingMessage
            ? task.messages.map((item) => item === existingMessage
              ? {
                  ...item,
                  content: finalContent ? event.content : item.content + event.content,
                  isPartial: !finalContent,
                }
              : item)
            : [...task.messages, {
                id: `live-${runId}`,
                role: "assistant",
                content: event.content,
                createdAt: event.createdAt,
                runId,
                isPartial: !finalContent,
              }];
        }
        return nextTask;
      }));
    };
    stream.onerror = () => {
      stream.close();
      window.setTimeout(() => { void loadTask(taskId); }, 250);
    };
    return () => stream.close();
  }, [activeRun?.id, activeRun?.status, selectedTask?.id]);

  useEffect(() => {
    const transcript = transcriptRef.current;
    if (transcript) transcript.scrollTo({ top: transcript.scrollHeight, behavior: "smooth" });
  }, [selectedTask?.messages.length, activeRun?.events.length]);

  useEffect(() => {
    setModel(models[provider][0]);
  }, [provider]);

  useEffect(() => {
    const handleShortcut = (event: globalThis.KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        document.querySelector<HTMLButtonElement>(".new-task-button")?.click();
      }
    };
    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, []);

  const createTask = async (title: string): Promise<Task> => {
    const response = await request<{ task: Task }>("/tasks", {
      method: "POST",
      body: JSON.stringify({ title }),
    });
    setTasks((current) => [response.task, ...current]);
    setSelectedId(response.task.id);
    return response.task;
  };

  const beginRun = async (promptText: string, attachmentIds = selectedAttachmentIds): Promise<void> => {
    if (!promptText.trim()) return;
    setError("");
    if (!apiKey.trim()) {
      setError("Add your API key above to start a task.");
      return;
    }
    setStarting(true);
    try {
      let task = selectedTask;
      if (!task) task = await createTask(promptText.trim().slice(0, 60));
      if (task.messages.length === 0 && task.title === "Untitled task") {
        const title = promptText.trim().replace(/\s+/g, " ").slice(0, 60);
        await request(`/tasks/${task.id}`, { method: "PATCH", body: JSON.stringify({ title }) });
      }
      const { run } = await request<{ run: AgentRun }>(`/tasks/${task.id}/runs`, {
        method: "POST",
        body: JSON.stringify({
          prompt: promptText.trim(),
          provider,
          model,
          apiKey: apiKey.trim(),
          attachmentIds,
        }),
      });
      const updated = await loadTask(task.id);
      if (updated && !updated.runs.some((item) => item.id === run.id)) {
        setTasks((current) => updateTask(current, task.id, (currentTask) => ({
          ...currentTask,
          runs: [...currentTask.runs, run],
        })));
      }
      setSelectedAttachmentIds([]);
      setPrompt("");
      composerRef.current?.focus();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not start the task.");
    } finally {
      setStarting(false);
    }
  };

  const submitPrompt = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (activeRun || starting) return;
    await beginRun(prompt);
  };

  const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void beginRun(prompt);
    }
  };

  const stopRun = async (): Promise<void> => {
    if (!activeRun) return;
    try {
      await request(`/runs/${activeRun.id}/cancel`, { method: "POST", body: "{}" });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not stop the run.");
    }
  };

  const retryRun = async (): Promise<void> => {
    if (!latestRun || activeRun) return;
    const availableIds = new Set(selectedTask?.attachments.map((attachment) => attachment.id) ?? []);
    await beginRun(latestRun.prompt, (latestRun.attachments ?? [])
      .map((attachment) => attachment.id)
      .filter((id) => availableIds.has(id)));
  };

  const createNewTask = async (): Promise<void> => {
    try {
      setError("");
      const wasShowingArchived = showArchived;
      setShowArchived(false);
      await createTask("Untitled task");
      if (wasShowingArchived) await loadTasks(true, false);
      setMobileTasksOpen(false);
      composerRef.current?.focus();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not create a task.");
    }
  };

  const toggleArchivedTasks = async (): Promise<void> => {
    const archived = !showArchived;
    setShowArchived(archived);
    setBusy(true);
    setError("");
    try {
      await loadTasks(false, archived);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not load archived tasks.");
    } finally {
      setBusy(false);
    }
  };

  const archiveSelectedTask = async (): Promise<void> => {
    if (!selectedTask) return;
    try {
      await request(`/tasks/${selectedTask.id}/${selectedTask.archivedAt ? "restore" : "archive"}`, {
        method: "POST",
        body: "{}",
      });
      setShowArchived(false);
      await loadTasks(false, false);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update this task.");
    }
  };

  const deleteSelectedTask = async (): Promise<void> => {
    if (!selectedTask || !window.confirm(`Permanently delete “${selectedTask.title}” and its files?`)) return;
    try {
      await request(`/tasks/${selectedTask.id}`, { method: "DELETE" });
      await loadTasks(false, showArchived);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete this task.");
    }
  };

  const exportSelectedTask = async (): Promise<void> => {
    if (!selectedTask) return;
    try {
      const response = await fetch(`${API_BASE}/tasks/${selectedTask.id}/export`);
      if (!response.ok) {
        const payload = await response.json() as { error?: string };
        throw new Error(payload.error || `Request failed (${response.status}).`);
      }
      const downloadUrl = URL.createObjectURL(await response.blob());
      const anchor = document.createElement("a");
      anchor.href = downloadUrl;
      anchor.download = `manus-alive-task-${selectedTask.id}.json`;
      anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 1_000);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not export this task.");
    }
  };

  const checkProviderKey = async (): Promise<void> => {
    if (!apiKey.trim()) {
      setKeyStatus({ ok: false, message: "Enter an API key first." });
      return;
    }
    setCheckingKey(true);
    setKeyStatus(null);
    try {
      const result = await request<{ message: string }>(`/providers/${provider}/check`, {
        method: "POST",
        body: JSON.stringify({ apiKey: apiKey.trim() }),
      });
      setKeyStatus({ ok: true, message: result.message });
    } catch (cause) {
      setKeyStatus({
        ok: false,
        message: cause instanceof Error ? cause.message : "The provider connection could not be verified.",
      });
    } finally {
      setCheckingKey(false);
    }
  };

  const clearProviderKey = (): void => {
    setApiKey("");
    setKeyVisible(false);
    setKeyStatus(null);
  };

  const copyArtifact = async (content: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      setError("Clipboard access was blocked by the browser.");
    }
  };

  const selectTask = async (taskId: string): Promise<void> => {
    setSelectedId(taskId);
    setSelectedAttachmentIds([]);
    setMobileTasksOpen(false);
    setError("");
    try {
      await loadTask(taskId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not open this task.");
    }
  };

  const providerName = provider === "openai" ? "OpenAI" : "Anthropic";
  const keyPlaceholder = provider === "openai" ? "sk-..." : "sk-ant-...";

  const uploadSelectedFiles = async (event: FormEvent<HTMLInputElement>): Promise<void> => {
    const input = event.currentTarget;
    const files = Array.from(input.files ?? []);
    input.value = "";
    if (!files.length) return;
    setError("");
    setUploadingFiles(true);
    try {
      let task = selectedTask;
      for (const file of files) {
        if (!task) {
          const title = file.name.replace(/\.[^.]+$/, "").trim().slice(0, 60) || "Review selected files";
          task = await createTask(title);
        }
        const attachment = await request<{ attachment: TaskAttachment }>(
          `/tasks/${task.id}/attachments?${new URLSearchParams({ name: file.name })}`,
          {
            method: "POST",
            headers: { "content-type": "application/octet-stream" },
            body: file,
          },
        );
        setTasks((current) => updateTask(current, task!.id, (currentTask) => ({
          ...currentTask,
          attachments: [...(currentTask.attachments ?? []), attachment.attachment],
        })));
        setSelectedAttachmentIds((current) => current.length < 4
          ? [...current, attachment.attachment.id]
          : current);
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not add the selected file.");
    } finally {
      setUploadingFiles(false);
    }
  };

  const removeAttachment = async (attachmentId: string): Promise<void> => {
    if (!selectedTask) return;
    try {
      await request(`/tasks/${selectedTask.id}/attachments/${attachmentId}`, { method: "DELETE" });
      setTasks((current) => updateTask(current, selectedTask.id, (task) => ({
        ...task,
        attachments: task.attachments.filter((attachment) => attachment.id !== attachmentId),
      })));
      setSelectedAttachmentIds((current) => current.filter((id) => id !== attachmentId));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not remove the selected file.");
    }
  };

  return (
    <div className="app-shell">
      <aside className={`sidebar ${mobileTasksOpen ? "sidebar--mobile-open" : ""}`}>
        <div className="brand-row">
          <div className="brand-mark" aria-hidden="true"><span>m</span><i /></div>
          <span className="brand-name">manus<span>alive</span></span>
          <button className="icon-button mobile-close" onClick={() => setMobileTasksOpen(false)} aria-label="Close task list"><X size={17} /></button>
        </div>
        <button className="new-task-button" onClick={() => void createNewTask()}>
          <Plus size={17} strokeWidth={2.2} />
          <span>New task</span>
          <kbd>⌘ K</kbd>
        </button>
        <div className="sidebar-label">
          <span>{showArchived ? "ARCHIVED" : "YOUR WORK"}</span>
          <button className="icon-button subtle-icon" onClick={() => void createNewTask()} aria-label="Create a task"><Plus size={15} /></button>
        </div>
        <button className="archive-filter" onClick={() => void toggleArchivedTasks()}>
          {showArchived ? "Show active tasks" : "Show archived tasks"}
        </button>
        <nav className="task-nav" aria-label="Recent tasks">
          {busy ? (
            <div className="nav-loading"><LoaderCircle size={15} className="spin" /> Loading tasks</div>
          ) : recentTasks.length > 0 ? recentTasks.map((task) => {
            const lastRun = task.runs.at(-1);
            return (
              <button
                className={`task-link ${selectedId === task.id ? "task-link--active" : ""}`}
                key={task.id}
                onClick={() => void selectTask(task.id)}
              >
                <MessageSquareText size={16} className="task-link-icon" />
                <span className="task-link-copy">
                  <span className="task-link-title">{task.title}</span>
                  <span className="task-link-meta">{lastRun ? statusLabel(lastRun.status) : "Ready"} <span>·</span> {relativeDate(task.updatedAt)}</span>
                </span>
                {lastRun?.status === "running" && <span className="live-dot" aria-label="Running" />}
              </button>
            );
          }) : (
            <div className="empty-sidebar">{showArchived ? "No archived tasks." : "Your tasks will live here."}</div>
          )}
        </nav>
        <div className="sidebar-footer">
          <div className="safety-note"><ShieldCheck size={16} /><span>Your keys stay yours.<br /><b>Never saved to disk.</b></span></div>
          <button className="help-button" onClick={() => setShowKeyHelp((value) => !value)}>
            <CircleHelp size={16} /> How it works <ChevronDown size={14} className={showKeyHelp ? "rotate" : ""} />
          </button>
          {showKeyHelp && <div className="help-copy">Runs use the API key in your current session only. It is sent directly to your selected provider and never stored with your tasks.</div>}
          <div className="sidebar-version"><span className="online-indicator" /> Personal workspace <span className="version-tag">BETA</span></div>
        </div>
      </aside>

      <main className="main-column">
        <header className="topbar">
          <div className="topbar-left">
            <button className="icon-button mobile-menu" onClick={() => setMobileTasksOpen(true)} aria-label="Open task list"><FolderOpen size={18} /></button>
            <div className="breadcrumb">
              <span>Workspace</span><span className="crumb-slash">/</span>
              <strong>{selectedTask?.title ?? "New task"}</strong>
              {selectedTask?.archivedAt && <span className="archived-label">Archived</span>}
            </div>
          </div>
          <div className="provider-controls">
            <label className="provider-select">
              <span className="provider-dot" />
              <select aria-label="AI provider" value={provider} onChange={(event) => { setProvider(event.target.value as ProviderId); clearProviderKey(); }}>
                <option value="openai">OpenAI</option>
                <option value="anthropic">Anthropic</option>
              </select>
              <ChevronDown size={13} />
            </label>
            <span className="control-divider" />
            <label className="model-select">
              <input
                list={`model-options-${provider}`}
                aria-label="Model"
                spellCheck={false}
                value={model}
                onChange={(event) => setModel(event.target.value)}
              />
              <datalist id={`model-options-${provider}`}>
                {models[provider].map((item) => <option key={item} value={item} />)}
              </datalist>
              <ChevronDown size={13} />
            </label>
            <span className="control-divider key-divider" />
            <div className="key-entry">
              <LockKeyhole size={13} />
              <input
                aria-label={`${providerName} API key`}
                autoComplete="off"
                spellCheck={false}
                type={keyVisible ? "text" : "password"}
                value={apiKey}
                onChange={(event) => { setApiKey(event.target.value); setKeyStatus(null); }}
                placeholder={keyPlaceholder}
                onKeyDown={(event) => {
                  if (event.key === "Enter") composerRef.current?.focus();
                }}
              />
              <button type="button" className="key-toggle" onClick={() => setKeyVisible((visible) => !visible)}>{keyVisible ? "Hide" : "Show"}</button>
              {apiKey && <button type="button" className="key-clear" onClick={clearProviderKey}>Clear</button>}
            </div>
            <button type="button" className="key-check" disabled={!apiKey.trim() || checkingKey} onClick={() => void checkProviderKey()}>
              {checkingKey ? <LoaderCircle size={12} className="spin" /> : "Test"}
            </button>
            {keyStatus && <span className={`key-status ${keyStatus.ok ? "key-status--ok" : "key-status--error"}`} role="status">{keyStatus.message}</span>}
          </div>
          {selectedTask && (
            <details className="task-menu">
              <summary aria-label="Task actions" title="Task actions"><MoreHorizontal size={17} /></summary>
              <div className="task-menu-items">
                <button onClick={() => void exportSelectedTask()}>Export task</button>
                <button onClick={() => void archiveSelectedTask()}>{selectedTask.archivedAt ? "Restore task" : "Archive task"}</button>
                <button className="task-menu-delete" onClick={() => void deleteSelectedTask()}>Delete task</button>
              </div>
            </details>
          )}
        </header>

        <div className="mobile-task-select">
          <select aria-label="Choose task" value={selectedId ?? ""} onChange={(event) => void selectTask(event.target.value)}>
            {tasks.map((task) => <option value={task.id} key={task.id}>{task.title}</option>)}
            {tasks.length === 0 && <option value="">No tasks yet</option>}
          </select>
          <button className="icon-button" onClick={() => void createNewTask()} aria-label="New task"><Plus size={17} /></button>
        </div>
        <div className="mobile-key-row">
          <span><LockKeyhole size={13} /> {providerName} key</span>
          <input
            aria-label={`${providerName} API key`}
            autoComplete="off"
            spellCheck={false}
            type={keyVisible ? "text" : "password"}
            value={apiKey}
            onChange={(event) => { setApiKey(event.target.value); setKeyStatus(null); }}
            placeholder={keyPlaceholder}
          />
          <button type="button" onClick={() => setKeyVisible((visible) => !visible)}>{keyVisible ? "Hide" : "Show"}</button>
          {apiKey && <button type="button" onClick={clearProviderKey}>Clear</button>}
          <button type="button" disabled={!apiKey.trim() || checkingKey} onClick={() => void checkProviderKey()}>
            {checkingKey ? "Testing…" : "Test"}
          </button>
        </div>
        {keyStatus && <div className={`mobile-key-status ${keyStatus.ok ? "key-status--ok" : "key-status--error"}`} role="status">{keyStatus.message}</div>}

        <section className="workspace-grid">
          <div className="conversation">
            <div className={`conversation-scroll ${selectedTask?.messages.length ? "conversation-scroll--active" : ""}`} ref={transcriptRef}>
              {selectedTask?.messages.length ? (
                <div className="conversation-thread">
                  {selectedTask.messages.map((message) => (
                    <article className={`message message--${message.role}`} key={message.id}>
                      {message.role === "assistant" && <div className="assistant-avatar"><Sparkles size={14} /></div>}
                      <div className="message-inner">
                        <div className="message-byline">
                          <span>{message.role === "user" ? "You" : "Manus Alive"}</span>
                          <time>{relativeDate(message.createdAt)}</time>
                        </div>
                        {message.role === "assistant" ? (
                          <>
                            <div className="markdown-content"><ReactMarkdown remarkPlugins={[remarkGfm]}>{message.content}</ReactMarkdown></div>
                            {message.isPartial && <small className="partial-note">Partial response · run did not finish</small>}
                          </>
                        ) : (
                          <p className="user-message-text">{message.content}</p>
                        )}
                        {message.attachments?.length ? (
                          <div className="message-attachment-list" aria-label="Files included in this request">
                            {message.attachments.map((attachment) => (
                              <span key={attachment.id}><Paperclip size={11} />{attachment.name}</span>
                            ))}
                          </div>
                        ) : null}
                      </div>
                    </article>
                  ))}
                  {activeRun && (
                    <div className="working-indicator" role="status" aria-live="polite">
                      <div className="assistant-avatar"><Sparkles size={14} /></div>
                      <span className="working-pulse" /><span>{activeRun.events.filter((item) => item.type === "status").at(-1)?.content || "Starting your task"}</span>
                    </div>
                  )}
                  {latestRun?.status === "failed" && !selectedTask?.archivedAt && (
                    <div className="retry-row">
                      <span>The last run didn't finish.</span>
                      <button onClick={() => void retryRun()}><ArrowDown size={14} /> Retry this task</button>
                    </div>
                  )}
                </div>
              ) : (
                <div className="welcome">
                  <div className="welcome-glyph"><span className="orbit orbit-one" /><span className="orbit orbit-two" /><Sparkles size={23} /></div>
                  <h1>What are we<br /><em>figuring out?</em></h1>
                  <p>Give Manus a goal. It’ll work through the details, keep you in the loop, and leave the useful bits right here.</p>
                  <div className="starter-prompts" aria-label="Example tasks">
                    <button onClick={() => setPrompt("Help me plan a focused week around my top three priorities.")}>
                      <span className="starter-icon starter-icon--green"><Clock3 size={15} /></span>
                      <span><b>Plan my week</b><small>Turn priorities into a clear plan</small></span>
                      <ArrowUp size={14} className="starter-arrow" />
                    </button>
                    <button onClick={() => setPrompt("Explain this topic clearly, then give me a short list of what to learn next.")}>
                      <span className="starter-icon starter-icon--blue"><Sparkles size={15} /></span>
                      <span><b>Learn something new</b><small>Get a clear, useful explanation</small></span>
                      <ArrowUp size={14} className="starter-arrow" />
                    </button>
                    <button onClick={() => setPrompt("Draft a concise project brief with a goal, milestones, risks, and next steps.")}>
                      <span className="starter-icon starter-icon--orange"><FileText size={15} /></span>
                      <span><b>Draft a project brief</b><small>Get from idea to first draft</small></span>
                      <ArrowUp size={14} className="starter-arrow" />
                    </button>
                  </div>
                </div>
              )}
            </div>
            <div className="composer-wrap">
              {error && <div className="error-banner" role="alert"><span>{error}</span><button aria-label="Dismiss error" onClick={() => setError("")}><X size={15} /></button></div>}
              <form className={`composer ${activeRun ? "composer--disabled" : ""}`} onSubmit={(event) => void submitPrompt(event)}>
                <input
                  ref={fileInputRef}
                  className="visually-hidden"
                  type="file"
                  accept=".txt,.md,.csv,.json,text/plain,text/markdown,text/csv,application/json"
                  multiple
                  onChange={(event) => void uploadSelectedFiles(event)}
                />
                <textarea
                  ref={composerRef}
                  aria-label="Describe the task"
                  placeholder={selectedTask?.messages.length ? "Ask a follow-up or give a new direction…" : "Tell Manus what you need done…"}
                  value={prompt}
                  onChange={(event) => setPrompt(event.target.value.slice(0, 12_000))}
                  onKeyDown={onComposerKeyDown}
                  rows={2}
                  disabled={Boolean(activeRun) || Boolean(selectedTask?.archivedAt)}
                />
                <div className="composer-file-tools">
                  <button
                    type="button"
                    className="attach-button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={Boolean(activeRun) || Boolean(selectedTask?.archivedAt) || uploadingFiles}
                  >
                    {uploadingFiles ? <LoaderCircle size={14} className="spin" /> : <Paperclip size={14} />}
                    {uploadingFiles ? "Adding files…" : "Add files"}
                  </button>
                  <span>Text, Markdown, CSV, JSON · 256 KB max each · 4 per run</span>
                </div>
                {selectedTask?.attachments.length ? (
                  <div className="composer-attachments" aria-label="Task files">
                    {selectedTask.attachments.map((attachment) => {
                      const checked = selectedAttachmentIds.includes(attachment.id);
                      const selectionFull = selectedAttachmentIds.length >= 4 && !checked;
                      const selectedSize = selectedTask.attachments
                        .filter((item) => selectedAttachmentIds.includes(item.id))
                        .reduce((total, item) => total + item.size, 0);
                      const selectionTooLarge = !checked && selectedSize + attachment.size > 400 * 1024;
                      return (
                        <div className={`composer-attachment ${checked ? "composer-attachment--selected" : ""}`} key={attachment.id}>
                          <label title={`${attachment.name} · ${Math.ceil(attachment.size / 1024)} KB`}>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={Boolean(activeRun) || Boolean(selectedTask?.archivedAt) || selectionFull || selectionTooLarge}
                              onChange={(event) => setSelectedAttachmentIds((current) =>
                                event.target.checked
                                  ? [...current, attachment.id]
                                  : current.filter((id) => id !== attachment.id),
                              )}
                            />
                            <FileText size={13} />
                            <span>{attachment.name}</span>
                            <small>{Math.ceil(attachment.size / 1024)} KB</small>
                          </label>
                          <button
                            type="button"
                            aria-label={`Remove ${attachment.name}`}
                            disabled={Boolean(activeRun) || Boolean(selectedTask?.archivedAt)}
                            onClick={() => void removeAttachment(attachment.id)}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      );
                    })}
                    <p>Only checked files are sent with your next request.</p>
                  </div>
                ) : null}
                <div className="composer-foot">
                  <span className="composer-hint"><span className="hint-key">↵</span> to send <span className="hint-separator">·</span> shift + ↵ for a new line</span>
                  {activeRun ? (
                    <button type="button" className="stop-button" onClick={() => void stopRun()}><StopCircle size={15} /> Stop run</button>
                  ) : (
                    <button type="submit" className="send-button" disabled={!prompt.trim() || starting || Boolean(selectedTask?.archivedAt)} aria-label="Start task">
                      {starting ? <LoaderCircle size={16} className="spin" /> : <ArrowUp size={17} />}
                    </button>
                  )}
                </div>
              </form>
              <div className="composer-disclaimer"><ShieldCheck size={12} /> AI can make mistakes. Review important details before you act.</div>
            </div>
          </div>

          <aside className="activity-panel">
            <div className="panel-heading">
              <div><span className="panel-kicker">TASK VIEW</span><h2>Work log</h2></div>
              {latestRun && <span className={`run-state run-state--${latestRun.status}`}>{latestRun.status === "running" ? <LoaderCircle size={12} className="spin" /> : latestRun.status === "completed" ? <Check size={12} /> : <span className="state-dot" />}{statusLabel(latestRun.status)}</span>}
            </div>
            {!latestRun ? (
              <div className="activity-empty">
                <div className="empty-mark"><span /></div>
                <p>Work appears here as it happens.</p>
                <span>Progress, tools, and saved notes — all in one place.</span>
              </div>
            ) : (
              <>
                <div className="run-summary">
                  <div className="run-summary-icon"><Sparkles size={15} /></div>
                  <div><strong>{latestRun.model}</strong><span>{providerName} · {relativeDate(latestRun.createdAt)}</span></div>
                </div>
                <div className="work-log">
                  <span className="section-caption">ACTIVITY</span>
                  {latestRun.events.length === 0 ? (
                    <div className="log-item"><span className="log-node log-node--active"><LoaderCircle size={11} className="spin" /></span><span>Starting your task</span></div>
                  ) : latestRun.events.filter((event) => event.type !== "assistant" && event.type !== "delta").map((event) => (
                    <div className={`log-item ${event.type === "error" ? "log-item--error" : ""}`} key={`${latestRun.id}-${event.id}`}>
                      <span className={`log-node ${event.type === "status" ? "log-node--active" : ""}`}>
                        {event.type === "status" ? <LoaderCircle size={11} className="spin" /> : event.type === "tool" ? <Check size={11} /> : <X size={11} />}
                      </span>
                      <span className="log-copy">{event.content}</span>
                      <time>{new Date(event.createdAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time>
                    </div>
                  ))}
                </div>
                {selectedTask && selectedTask.artifacts.length > 0 && (
                  <div className="artifacts-section">
                    <span className="section-caption">SAVED NOTES <span>{selectedTask.artifacts.length}</span></span>
                    {selectedTask.artifacts.map((artifact) => (
                      <details className="artifact" key={artifact.id}>
                        <summary><FileText size={15} /><span>{artifact.title}</span><button type="button" aria-label={`Copy ${artifact.title}`} onClick={(event) => { event.preventDefault(); void copyArtifact(artifact.content); }}><span>{copied ? <Check size={13} /> : "Copy"}</span></button></summary>
                        <div className="artifact-content"><ReactMarkdown remarkPlugins={[remarkGfm]}>{artifact.content}</ReactMarkdown></div>
                      </details>
                    ))}
                  </div>
                )}
              </>
            )}
            <div className="panel-footer">
              <LockKeyhole size={13} />
              <span>Private to your workspace</span>
              <span className="panel-footer-dot">·</span>
              <span>Keys not stored</span>
            </div>
          </aside>
        </section>
      </main>
      {mobileTasksOpen && <button className="mobile-scrim" onClick={() => setMobileTasksOpen(false)} aria-label="Close navigation" />}
    </div>
  );
}

export default App;
