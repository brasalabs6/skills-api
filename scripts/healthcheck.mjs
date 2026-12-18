const host = process.env.HOST ?? "127.0.0.1";
const port = process.env.PORT ?? "8787";
const base = `http://${host}:${port}`;

async function check(path) {
  const url = base + path;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const body = await res.text();
    return { path, url, status: res.status, ok: res.status === 200, body };
  } catch (error) {
    return { path, url, status: 0, ok: false, body: String(error) };
  }
}

const results = [];
for (const path of ["/healthz", "/readyz"]) results.push(await check(path));

for (const r of results) {
  console.log(`${r.ok ? "OK" : "FAIL"} ${r.url} status=${r.status} body=${r.body}`);
}

const healthy = results.every((r) => r.ok);
if (!healthy) {
  console.error(`healthcheck failed: ${results.filter((r) => !r.ok).map((r) => r.path).join(", ")}`);
  process.exit(1);
}
console.log("healthcheck ok: /healthz and /readyz returned 200");
