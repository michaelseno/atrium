import path from "node:path";
import { parseArgs } from "node:util";
import { openDb } from "./db/connection";
import { Repo } from "./db/repo";
import { listProjects, registerProject } from "./projects/registry";

const USAGE = `usage:
  atrium project add <path> --test "<cmd>" [--setup "<cmd>"] [--lint "<cmd>"] [--deny "<glob,glob>"] [--name <name>]
  atrium project list`;

function openRepo(): Repo {
  const dir = process.env.ATRIUM_DATA_DIR ?? "./data";
  return new Repo(openDb(path.join(dir, "atrium.db")));
}

async function main(argv: string[]): Promise<number> {
  const [group, cmd, ...rest] = argv;
  if (group !== "project" || (cmd !== "add" && cmd !== "list")) { console.error(USAGE); return 2; }

  if (cmd === "list") {
    const projects = listProjects(openRepo());
    if (projects.length === 0) console.log("(no projects)");
    for (const p of projects) {
      console.log(`${p.id}  ${p.name}  ${p.path}  github_repo=${p.github_repo ?? "-"}  branch=${p.settings.defaultBranch}`);
    }
    return 0;
  }

  const { values, positionals } = parseArgs({
    args: rest, allowPositionals: true,
    options: { test: { type: "string" }, setup: { type: "string" }, lint: { type: "string" }, deny: { type: "string" }, name: { type: "string" } },
  });
  if (positionals.length !== 1) { console.error(USAGE); return 2; }
  if (!values.test) { console.error("error: --test is required (QA verification needs it)"); return 2; }
  try {
    const p = await registerProject(openRepo(), {
      path: positionals[0]!, name: values.name,
      settings: {
        commands: { test: values.test, setup: values.setup, lint: values.lint },
        deniedPaths: values.deny ? values.deny.split(",").map((s) => s.trim()).filter(Boolean) : [],
      },
    });
    console.log(`registered ${p.name} (${p.id}) github_repo=${p.github_repo ?? "-"} branch=${p.settings.defaultBranch}`);
    return 0;
  } catch (e) {
    console.error(`error: ${(e as Error).message}`);
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
