// P2 verification: does Bun's req.signal fire on client disconnect?
// Start a server with a slow handler, connect, abort mid-flight, check signal.
const ac = new AbortController();
let signalFired = false;
let handlerDone = false;

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    req.signal?.addEventListener("abort", () => {
      signalFired = true;
      console.log("SIGNAL FIRED — client disconnect detected");
    });
    // simulate a long turn (provider stream)
    await new Promise((r) => setTimeout(r, 3000));
    handlerDone = true;
    return new Response("done");
  },
});

console.log(`server on ${server.port}`);
// connect + abort after 500ms
const p = fetch(`http://localhost:${server.port}`, { signal: ac.signal }).catch((e) => {
  console.log("client fetch aborted:", e instanceof Error ? e.name : String(e));
});
setTimeout(() => {
  console.log("aborting client...");
  ac.abort();
}, 500);
await p;
await new Promise((r) => setTimeout(r, 3500)); // let handler finish
console.log(`signalFired=${signalFired} handlerDone=${handlerDone}`);
server.stop();
if (!signalFired) {
  console.log("FAIL: req.signal did NOT fire on disconnect");
  process.exit(1);
}
console.log("PASS: req.signal fires on client disconnect");
