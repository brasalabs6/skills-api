import { createServer } from "node:https";
import { appendFileSync, readFileSync } from "node:fs";

const port = 0;
const cert = readFileSync(process.env.RECEIVER_CERT);
const key = readFileSync(process.env.RECEIVER_KEY);
const logPath = process.env.RECEIVER_LOG;
const mode = process.env.RECEIVER_MODE ?? "ok";

const server = createServer({ cert, key }, (req, res) => {
  const chunks = [];
  req.on("data", (chunk) => chunks.push(chunk));
  req.on("end", () => {
    const rawBody = Buffer.concat(chunks).toString("utf8");
    if (logPath) {
      appendFileSync(
        logPath,
        JSON.stringify({ headers: req.headers, rawBody, body: JSON.parse(rawBody || "{}") }) + "\n",
      );
    }
    res.statusCode = mode === "fail" ? 500 : 200;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: mode !== "fail" }));
  });
});

server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  console.log(JSON.stringify({ event: "receiver.listening", port: address.port }));
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
