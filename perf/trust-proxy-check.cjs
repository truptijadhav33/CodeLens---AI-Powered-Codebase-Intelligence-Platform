const express = require("../server/node_modules/express");

async function check(hops) {
  const app = express();
  app.set("trust proxy", hops);
  app.get("/", (req, res) => res.json({ ip: req.ip, ips: req.ips }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const port = server.address().port;
  // Simulates chain: client 127.0.0.1 (socket) <- XFF [spoofed-client, vercel-proxy]
  const res = await fetch(`http://127.0.0.1:${port}/`, {
    headers: { "X-Forwarded-For": "203.0.113.9, 198.51.100.7" },
  });
  const body = await res.text();
  console.log(`trust proxy=${hops} -> ${body}`);
  await new Promise((r) => server.close(r));
}

(async () => {
  for (const hops of [0, 1, 2, true]) await check(hops);
})();
