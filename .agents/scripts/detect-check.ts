// One-off: verify goose stdin-mode model flags parse (no clap error).
const args = ["run", "-i", "-", "--model", "google"];
console.log("args:", JSON.stringify(args));
const proc = Bun.spawn(["cmd", "/c", "C:\\Program Files\\Goose\\dist-windows\\resources\\bin\\goose.exe", ...args], {
  stdout: "pipe", stderr: "pipe", stdin: "pipe",
});
proc.stdin.write("Reply with exactly: ok");
proc.stdin.end();
const timer = setTimeout(() => proc.kill(), 45_000);
const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
clearTimeout(timer);
console.log("code:", await proc.exited);
console.log("out:", out.trim().slice(0, 200));
console.log("err:", err.trim().slice(0, 300));
console.log("clap parse error present:", err.includes("--instructions"));
