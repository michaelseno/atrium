// Dev wrapper: one random token shared by the API server and Vite; both die together.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

const env = {
  ...process.env,
  ATRIUM_DEV: "1",
  ATRIUM_DEV_TOKEN: randomBytes(24).toString("hex"),
  ATRIUM_DEV_ORIGIN: "http://localhost:5173",
};
const kids = [
  spawn("npx", ["tsx", "watch", "src/server/main.ts"], { env, stdio: "inherit" }),
  spawn("npx", ["vite"], { env, stdio: "inherit" }),
];
const stop = () => kids.forEach((k) => k.kill("SIGTERM"));
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
kids.forEach((k) => k.on("exit", stop));
