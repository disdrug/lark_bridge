import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { checkCopilotAuthPreflight } from "../scripts/lib/copilot-preflight.js";

function fakeCopilotSource({
  protocolVersion = 4,
  authenticated = true,
  hang = false,
}) {
  return `#!${process.execPath}
let buffer = Buffer.alloc(0);
const protocolVersion = ${JSON.stringify(protocolVersion)};
const authenticated = ${JSON.stringify(authenticated)};
const hang = ${JSON.stringify(hang)};
function send(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  process.stdout.write("Content-Length: " + body.byteLength + "\\r\\n\\r\\n");
  process.stdout.write(body);
}
function handle(message) {
  if (hang) return;
  if (message.method === "connect") {
    send({ jsonrpc: "2.0", id: message.id, result: { ok: true, protocolVersion } });
  } else if (message.method === "status.get") {
    send({ jsonrpc: "2.0", id: message.id, result: { version: "1.2.3", protocolVersion } });
  } else if (message.method === "auth.getStatus") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        isAuthenticated: authenticated,
        authType: "user",
        login: "SENTINEL_LOGIN_MUST_NOT_APPEAR",
        statusMessage: "SENTINEL_STATUS_MUST_NOT_APPEAR",
      },
    });
  }
}
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf("\\r\\n\\r\\n");
    if (headerEnd === -1) return;
    const header = buffer.subarray(0, headerEnd).toString("ascii");
    const match = /content-length:\\s*(\\d+)/i.exec(header);
    const length = Number(match[1]);
    if (buffer.byteLength < headerEnd + 4 + length) return;
    const body = buffer.subarray(headerEnd + 4, headerEnd + 4 + length).toString("utf8");
    buffer = buffer.subarray(headerEnd + 4 + length);
    handle(JSON.parse(body));
  }
});
process.stdin.on("end", () => process.exit(0));
process.stdin.resume();
`;
}

async function makeFakeCopilot(t, options = {}) {
  const directory = await fsp.mkdtemp(
    path.join(os.tmpdir(), "lark-preflight-test-"),
  );
  t.after(() => fsp.rm(directory, { recursive: true, force: true }));
  const executable = path.join(directory, "copilot");
  await fsp.writeFile(executable, fakeCopilotSource(options), { mode: 0o700 });
  return executable;
}

const SOURCE_ENV = {
  PATH: path.dirname(process.execPath),
  HOME: os.homedir(),
};

test("preflight reports an authenticated protocol 4 CLI without leaking identity", async (t) => {
  const executable = await makeFakeCopilot(t);
  const result = await checkCopilotAuthPreflight(executable, {
    sourceEnv: SOURCE_ENV,
  });
  assert.equal(result.authenticated, true);
  assert.equal(result.protocolVersion, 4);
  assert.equal(result.version, "1.2.3");
  assert.equal(JSON.stringify(result).includes("SENTINEL"), false);
});

test("preflight rejects an unauthenticated CLI with copilot login guidance", async (t) => {
  const executable = await makeFakeCopilot(t, { authenticated: false });
  await assert.rejects(
    checkCopilotAuthPreflight(executable, { sourceEnv: SOURCE_ENV }),
    (error) => {
      assert.equal(error.code, "COPILOT_AUTH_REQUIRED");
      assert.match(error.message, /copilot login/u);
      assert.equal(error.message.includes("SENTINEL"), false);
      return true;
    },
  );
});

test("preflight rejects an unsupported protocol with update guidance", async (t) => {
  const executable = await makeFakeCopilot(t, { protocolVersion: 3 });
  await assert.rejects(
    checkCopilotAuthPreflight(executable, { sourceEnv: SOURCE_ENV }),
    (error) => {
      assert.equal(error.code, "COPILOT_PROTOCOL_UNSUPPORTED");
      assert.match(error.message, /npm install -g @github\/copilot/u);
      return true;
    },
  );
});

test("preflight rejects a missing executable safely", async (t) => {
  const directory = await fsp.mkdtemp(
    path.join(os.tmpdir(), "lark-preflight-missing-"),
  );
  t.after(() => fsp.rm(directory, { recursive: true, force: true }));
  await assert.rejects(
    checkCopilotAuthPreflight(path.join(directory, "missing-copilot"), {
      sourceEnv: SOURCE_ENV,
    }),
    (error) => {
      assert.equal(error.code, "COPILOT_NOT_FOUND");
      assert.match(error.message, /npm install -g @github\/copilot/u);
      assert.equal(error.message.includes("README.md"), false);
      assert.equal(error.message.includes("copilot login"), false);
      assert.equal(error.message.includes("sudo"), false);
      return true;
    },
  );
});

test("preflight maps a non-responsive CLI to a timeout", async (t) => {
  const executable = await makeFakeCopilot(t, { hang: true });
  await assert.rejects(
    checkCopilotAuthPreflight(executable, {
      sourceEnv: SOURCE_ENV,
      timeoutMs: 150,
      stopTimeoutMs: 150,
    }),
    (error) => {
      assert.equal(error.code, "COPILOT_AUTH_TIMEOUT");
      assert.match(error.message, /copilot --version/u);
      return true;
    },
  );
});
