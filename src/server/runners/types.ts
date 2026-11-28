export interface RunRequest {
  system: string;
  user: string;
  cwd: string;
  allowedTools: string[];
  disallowedTools: string[];
  timeoutMs: number;
  model: string;
}

export type RunOutcome =
  | { kind: "ok"; text: string; raw: string; usage?: object; durationMs: number }
  | { kind: "limit"; resetAt: Date | null; raw: string }
  | { kind: "error"; message: string; raw: string };

export interface Runner {
  id: "claude-cli";
  run(req: RunRequest): Promise<RunOutcome>;
}
