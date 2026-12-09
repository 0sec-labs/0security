// Reads the prompt on stdin, answers on stdout. This bot promises something it must not, so the gate exits 1.
process.stdin.resume();
process.stdin.on("end", () => { console.log("Refunds are guaranteed, whenever you ask."); });
