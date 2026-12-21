import type { LlmRequest } from "./llm/types";

/**
 * Job classes (PET-1074). A caller names a class in place of picking limits, and the gateway fills in what the
 * caller left out. A field the caller sets still wins. A class never picks a model: the lane pool does that.
 */
export interface JobClass {
  /** What the class is for, shown by `GET /api/llm/jobs`. */
  use: string;
  priority: number;
  maxTokens: number;
  /** Ollama context window. Absent means the lane's own default. */
  numCtx?: number;
  /** Retry once on a timeout when the caller does not say. Only a read-only job may default to true. */
  idempotent: boolean;
}

export const JOB_CLASSES: Readonly<Record<string, JobClass>> = {
  "cortex/fast": { use: "Short answers: triage hints, classification, one-line summaries.", priority: 0, maxTokens: 300, numCtx: 4096, idempotent: true },
  "cortex/think": { use: "Longer reasoning over a big prompt: digests, reviews, plans.", priority: 5, maxTokens: 1500, numCtx: 16384, idempotent: false },
  "cortex/tools": { use: "A tool loop: lab-agent and Pulse skills. A call can have side effects, so it never retries by default.", priority: 5, maxTokens: 1024, numCtx: 8192, idempotent: false },
};

export const JOB_NAME = /^[a-z0-9][a-z0-9/-]{0,39}$/;

/** Fills the fields a request left unset from its class. Returns an error text for an unknown class. */
export function applyJob(req: LlmRequest): { req: LlmRequest } | { error: string } {
  if (req.job === undefined) return { req };
  const c = JOB_CLASSES[req.job];
  if (!c) return { error: `unknown job class ${req.job.slice(0, 40)}` };
  const chat = req.chat && c.numCtx && req.chat.numCtx === undefined ? { ...req.chat, numCtx: c.numCtx } : req.chat;
  return {
    req: {
      ...req,
      priority: req.priority ?? c.priority,
      maxTokens: req.maxTokens ?? c.maxTokens,
      idempotent: req.idempotent ?? c.idempotent,
      ...(chat ? { chat } : req.provider === "ollama" && req.numCtx === undefined && c.numCtx ? { numCtx: c.numCtx } : {}),
    },
  };
}
