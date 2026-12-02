import { spawn } from "node:child_process";

const npxCmd = process.platform === "win32" ? "npx.cmd" : "npx";

const serverProc = spawn(process.execPath, ["--watch", "src/server/index.ts"], {
  stdio: "inherit",
  env: process.env,
});

const viteProc = spawn(npxCmd, ["vite"], {
  stdio: "inherit",
  env: process.env,
});

const children = [serverProc, viteProc];
let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;

  for (const child of children) {
    if (!child.killed && child.exitCode === null) {
      child.kill(signal);
    }
  }

  const forceTimer = setTimeout(() => {
    for (const child of children) {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
      }
    }
    process.exit(0);
  }, 3000);
  forceTimer.unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

for (const child of children) {
  child.on("exit", (code) => {
    if (!shuttingDown) {
      shutdown("SIGTERM");
      process.exitCode = code ?? 1;
    }
  });
}
