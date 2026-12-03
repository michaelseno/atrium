export interface RunRequest {
  system: string;
  user: string;
  cwd: string;
  allowedTools: string[];
  disallowedTools: string[];
  timeoutMs: number;
  model: string;
  /** Project-declared env var names allowed through to the child (ProjectSettings.env). */
  projectEnv?: string[];
  /** Aborting kills the run's process group (as on timeout); the run resolves as error "aborted". */
  signal?: AbortSignal;
}

/** Tokens one model consumed in one run (provider-neutral; counters are non-negative integers). */
export interface ModelTokens {
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
}

/**
 * `deniedCommands`: shell commands the run tried that the permission layer refused (verbatim, deduplicated,
 * in order). Provider-neutral; set only when non-empty.
 */
export type RunOutcome =
  | { kind: "ok"; text: string; raw: string; usage?: object; durationMs: number; modelObserved?: string; modelUsage?: ModelTokens[]; deniedCommands?: string[] }
  | { kind: "limit"; resetAt: Date | null; raw: string }
  /** `modelUsage` is set when the CLI still reported parseable usage (e.g. `is_error: true`): tokens were spent. */
  | { kind: "error"; message: string; raw: string; modelUsage?: ModelTokens[]; deniedCommands?: string[] };

export interface Runner {
  id: "claude-cli";
  run(req: RunRequest): Promise<RunOutcome>;
  /** CLI version for run provenance; null when unknown. */
  cliVersion?(): Promise<string | null>;
}
