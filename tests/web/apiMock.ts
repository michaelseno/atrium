import { vi } from "vitest";

/** Replace every endpoint of src/web/api with a vi.fn (types, ApiError etc. stay real). */
export function apiMock<T extends object>(orig: T): T {
  return {
    ...orig,
    listProjects: vi.fn(), listTasks: vi.fn(), createTask: vi.fn(), getTask: vi.fn(), getTimeline: vi.fn(),
    sendMessage: vi.fn(), lockTask: vi.fn(), cancelTask: vi.fn(), listOpenDecisions: vi.fn(), listRunners: vi.fn(),
    getActivity: vi.fn(), approve: vi.fn(), sendBack: vi.fn(), answerDecision: vi.fn(), getRun: vi.fn(),
    uploadAttachment: vi.fn(), deleteAttachment: vi.fn(),
    getProjectMemory: vi.fn(), saveProjectMemory: vi.fn(), initProjectMemory: vi.fn(), getGitHubContext: vi.fn(), refreshGitHubContext: vi.fn(), acknowledgeProjectMemory: vi.fn(),
    getUsageSummary: vi.fn(), getUsageTrend: vi.fn(), getTaskUsage: vi.fn(),
  };
}
