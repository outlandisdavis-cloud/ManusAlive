export type ProviderId = "openai" | "anthropic";
export type RunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
export type EventType = "status" | "tool" | "assistant" | "delta" | "error";

export interface Message {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: string;
  runId?: string;
  attachments?: TaskAttachment[];
  isPartial?: boolean;
}

export interface RunEvent {
  id: number;
  type: EventType;
  content: string;
  createdAt: string;
  toolName?: string;
}

export interface AgentRun {
  id: string;
  taskId: string;
  status: RunStatus;
  provider: ProviderId;
  model: string;
  prompt: string;
  createdAt: string;
  updatedAt: string;
  events: RunEvent[];
  attachments?: TaskAttachment[];
}

export interface TaskAttachment {
  id: string;
  name: string;
  mediaType: string;
  size: number;
  createdAt: string;
}

export interface Task {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string;
  messages: Message[];
  runs: AgentRun[];
  artifacts: ToolArtifact[];
  attachments: TaskAttachment[];
}

export interface ToolArtifact {
  id: string;
  title: string;
  content: string;
  createdAt: string;
}
