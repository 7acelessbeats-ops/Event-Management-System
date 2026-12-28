import { createServer } from "node:http";
import { createLogger, initTracing } from "@ep/observability";

// WhatsApp Messaging Gateway (Meta Cloud API + Flows). Built in Wave 1.7.
const service = "messaging";
const tracing = initTracing({ serviceName: service });
const log = createLogger({ service });
const port = Number(process.env.PORT ?? 3000);

const server = createServer((req, res) => {
  if (req.url === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", service }));
    return;
  }
  res.writeHead(404).end();
});

server.listen(port, "127.0.0.1", () => log.info({ port }, "listening"));

process.on("SIGTERM", () => {
  server.close();
  void tracing.shutdown();
});
