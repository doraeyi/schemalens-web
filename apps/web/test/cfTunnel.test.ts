import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import { describeRejection, tunnelStream } from "../src/lib/server/db/cf-tunnel";
import { redactHosts } from "../src/lib/server/db/redact";

const TOKEN = { hostname: "db.example.test", clientId: "id.access", clientSecret: "secret" };

let server: Server | undefined;
afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

function listen(s: Server): Promise<number> {
  server = s;
  return new Promise((resolve) => s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port)));
}

function streamError(stream: NodeJS.ReadableStream): Promise<Error> {
  return new Promise((resolve) => stream.on("error", resolve));
}

describe("describeRejection", () => {
  it("explains Access rejections and keeps title + ray", () => {
    const msg = describeRejection(403, "Forbidden", "8f1a2b3c4d-TPE");
    expect(msg).toContain("HTTP 403");
    expect(msg).toContain("Service Token");
    expect(msg).toContain("Forbidden");
    expect(msg).toContain("Ray 8f1a2b3c4d-TPE");
  });

  it("points at the WAF when Cloudflare's bot challenge answers", () => {
    const msg = describeRejection(403, "Just a moment...", "abc");
    expect(msg).toContain("機器人驗證");
    expect(msg).toContain("WAF");
  });

  it("treats a 302 to the Access login page as a token problem", () => {
    expect(describeRejection(302)).toContain("Service Token");
  });
});

describe("tunnelStream", () => {
  it("turns a Cloudflare 403 into a readable error with the page title and cf-ray", async () => {
    const port = await listen(
      createServer((_req, res) => {
        res.writeHead(403, { "content-type": "text/html", "cf-ray": "8f00test-TPE" });
        res.end("<html><head><title>Access denied | db.example.test</title></head></html>");
      }),
    );
    const stream = tunnelStream(TOKEN, `ws://127.0.0.1:${port}`);
    const err = await streamError(stream);
    expect(err.message).toContain("HTTP 403");
    expect(err.message).toContain("Access denied");
    expect(err.message).toContain("Ray 8f00test-TPE");
  });

  it("sends the Service Token headers and passes bytes through both ways", async () => {
    const http = createServer();
    const wss = new WebSocketServer({ server: http });
    let headers: Record<string, string | string[] | undefined> = {};
    wss.on("connection", (socket, req) => {
      headers = req.headers;
      socket.on("message", (data) => socket.send(Buffer.concat([Buffer.from("echo:"), data as Buffer])));
    });
    const port = await listen(http);

    const stream = tunnelStream(TOKEN, `ws://127.0.0.1:${port}`);
    const reply = new Promise<string>((resolve) => stream.once("data", (chunk: Buffer) => resolve(chunk.toString())));
    stream.write(Buffer.from("hello"));
    expect(await reply).toBe("echo:hello");
    expect(headers["cf-access-client-id"]).toBe("id.access");
    expect(headers["cf-access-client-secret"]).toBe("secret");
    stream.destroy();
    wss.close();
  });
});

describe("redactHosts (used by /api/ping, which needs no login)", () => {
  it("removes known hosts, domains and IPs", () => {
    const out = redactHosts(
      "connect ETIMEDOUT db-liam.name404.com:443 via 10.0.0.5:13306 (kaikaizhen.myasustor.com)",
      ["db-liam.name404.com"],
    );
    expect(out).not.toMatch(/name404|myasustor|10\.0\.0\.5/);
    expect(out).toContain("ETIMEDOUT");
  });

  it("keeps MySQL error text readable", () => {
    expect(redactHosts("ER_ACCESS_DENIED_ERROR: Access denied for user 'schemalens'", [])).toBe(
      "ER_ACCESS_DENIED_ERROR: Access denied for user 'schemalens'",
    );
  });
});
