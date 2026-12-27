// Entry point of the compiled app. There is no script on disk to start for each
// statement (src/server/exec.js), so the app starts itself with --run-job.
if (process.argv[2] === "--run-job") await import("../src/server/exec-child.js");
else await import("./cli.js");
