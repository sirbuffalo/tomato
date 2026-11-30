// Runs the Tomato toolchain off the page thread, so a program that never ends can be stopped by terminating this worker.
// What the program prints goes to the page while it runs ({ id, chunks: [[stream, text], ...] }); the result ({ id, result }) comes last.
importScripts("wasi.js", "llvm.js", "tomato.js");
var toolchain = new TomatoWasm("");
onmessage = function (e) {
  var id = e.data.id;
  toolchain.build(e.data.source, { repl: !!e.data.repl, inputs: e.data.inputs || [], stdin: e.data.stdin || "", ask: !!e.data.ask, timeoutMs: e.data.timeoutMs || 5000,
    tty: !!e.data.tty, outputLimit: e.data.outputLimit || 0, onOutput: function (chunks) { postMessage({ id: id, chunks: chunks }); } }).then(
    function (r) { postMessage({ id: id, result: r }); },
    function (err) { postMessage({ id: id, result: { ok: false, stage: "run", error: String(err && err.message || err) } }); });
};
