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

export type RunOutcome =
  | { kind: "ok"; text: string; raw: string; usage?: object; durationMs: number; modelObserved?: string }
  | { kind: "limit"; resetAt: Date | null; raw: string }
  | { kind: "error"; message: string; raw: string };

export interface Runner {
  id: "claude-cli";
  run(req: RunRequest): Promise<RunOutcome>;
  /** CLI version for run provenance; null when unknown. */
  cliVersion?(): Promise<string | null>;
}
