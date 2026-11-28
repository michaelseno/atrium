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
