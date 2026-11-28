// Live bridge gate test — pins what the Unity bridge REFUSES, against a real editor.
// Gated: only runs when UNITY_MCP_LIVE=1 (requires an open Unity editor with the MCP plugin).
// Read-only: every probe is GET /api/ping.
//
// Why it exists: the bridge answers a wrong Host header with 400 only because the plugin
// registers its listener on the exact prefix http://127.0.0.1:<port>/ (MCPBridgeServer.cs,
// Prefixes.Add). Nothing in the request gate checks Host. A change to a wildcard prefix
// (http://+:<port>/ or http://*:<port>/) would open the bridge to DNS rebinding with no
// failing test. This file is that failing test.
//
//   UNITY_MCP_LIVE=1 npm run test:live

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const LIVE = process.env.UNITY_MCP_LIVE === "1";

/** Ports of the editors in the shared registry file, or UNITY_MCP_PORT when set. */
function livePorts() {
  if (process.env.UNITY_MCP_PORT) return [Number(process.env.UNITY_MCP_PORT)];
  try {
    const file = join(process.env.LOCALAPPDATA || "", "UnityMCP", "instances.json");
    const parsed = JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
    const list = Array.isArray(parsed) ? parsed : Object.values(parsed.instances ?? parsed);
    return list.map((i) => Number(i?.port)).filter((p) => Number.isInteger(p) && p > 0);
  } catch {
    return [];
  }
}

/** GET /api/ping on 127.0.0.1 with extra headers. Resolves to the status code, or 0 on no answer. */
function pingStatus(port, headers = {}) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: "/api/ping", method: "GET", headers, timeout: 5000 },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(0));
    req.end();
  });
}

describe("live bridge gate (what the bridge refuses)", { skip: !LIVE && "set UNITY_MCP_LIVE=1 with a running Unity editor" }, () => {
  test("a foreign Host header is refused on every editor that answers", async () => {
    const ports = livePorts();
    assert.ok(ports.length >= 1, "at least one editor in the registry file");
    let answered = 0;
    for (const port of ports) {
      // An editor that is busy (compiling, play mode, unfocused) may not answer a plain ping.
      // The refusals below come from the listener itself, so they are checked either way.
      if ((await pingStatus(port)) === 200) answered++;
      for (const host of [`evil.example:${port}`, "evil.example", `localhost:${port}`]) {
        const status = await pingStatus(port, { Host: host });
        assert.ok(status >= 400 && status < 500, `port ${port}, Host "${host}" -> ${status}, expected a 4xx refusal`);
      }
      console.error(`[live] port ${port}: foreign Host refused`);
    }
    console.error(`[live] ${answered} of ${ports.length} editors answered a plain ping`);
  });

  test("a foreign Origin is refused with 403", async () => {
    for (const port of livePorts()) {
      const status = await pingStatus(port, { Origin: "http://evil.example" });
      assert.equal(status, 403, `port ${port}, foreign Origin -> ${status}`);
    }
  });
});
