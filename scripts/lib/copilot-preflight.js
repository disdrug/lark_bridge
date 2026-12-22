import { spawn as spawnDefault } from "node:child_process";
import { constants as fsConstants, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { checkCopilotAuthWithDeps } from "../../src/copilot-core.js";
import { InstallerError } from "./common.js";

const PREFLIGHT_TEMP_PREFIX = "larkbridge-copilot-preflight-";
const MAX_HEADER_BYTES = 8 * 1024;
const MAX_MESSAGE_BYTES = 1024 * 1024;
const STOP_GRACE_MS = 300;
const TERMINATE_GRACE_MS = 1000;

async function verifyCopilotExecutable(copilotPath) {
  if (
    typeof copilotPath !== "string" ||
    !path.isAbsolute(copilotPath) ||
    /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(copilotPath)
  ) {
    throw new Error("invalid copilot path");
  }
  const stats = await fsp.stat(copilotPath);
  if (!stats.isFile()) {
    throw new Error("copilot is not a file");
  }
  await fsp.access(copilotPath, fsConstants.X_OK);
}

async function makePreflightTempDirectory() {
  const directory = await fsp.mkdtemp(
    path.join(os.tmpdir(), PREFLIGHT_TEMP_PREFIX),
  );
  await fsp.chmod(directory, 0o700).catch(() => {});
  return directory;
}

async function removePreflightTempDirectory(directory) {
  const resolvedDirectory = path.resolve(directory);
  const resolvedTempRoot = path.resolve(os.tmpdir());
  if (
    path.dirname(resolvedDirectory) !== resolvedTempRoot ||
    !path.basename(resolvedDirectory).startsWith(PREFLIGHT_TEMP_PREFIX)
  ) {
    throw new Error("invalid temporary directory");
  }
  await fsp.rm(resolvedDirectory, { recursive: true, force: true });
}

function writeFrame(stream, message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  const header = Buffer.from(
    `Content-Length: ${body.byteLength}\r\n\r\n`,
    "ascii",
  );
  stream.write(Buffer.concat([header, body]));
}

function createPreflightClient(clientOptions, { spawn }) {
  const runtime = clientOptions?.runtime;
  if (
    !runtime ||
    typeof runtime.path !== "string" ||
    typeof runtime.workingDirectory !== "string"
  ) {
    throw new Error("invalid runtime options");
  }
  const workingDirectory = runtime.workingDirectory;
  const runtimeEnv = runtime.env;
  const extraArgs = Array.isArray(runtime.args) ? runtime.args : [];

  let child = null;
  let buffer = Buffer.alloc(0);
  let nextId = 1;
  let exited = false;
  let failure = null;
  const pending = new Map();

  const rejectPending = (error) => {
    for (const entry of pending.values()) {
      entry.reject(error);
    }
    pending.clear();
  };

  const fail = (error) => {
    if (!failure) {
      failure = error;
    }
    exited = true;
    rejectPending(failure);
  };

  const handleMessage = (message) => {
    if (!message || typeof message !== "object") {
      return;
    }
    if (message.id !== undefined && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      if (message.error !== undefined) {
        entry.reject(new Error("copilot request failed"));
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    if (
      message.method !== undefined &&
      message.id !== undefined &&
      child?.stdin &&
      !child.stdin.destroyed
    ) {
      try {
        writeFrame(child.stdin, {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: "Method not found" },
        });
      } catch {
        // Best effort; the parent request will resolve or time out.
      }
    }
  };

  const parseMessages = () => {
    while (!failure) {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        if (buffer.byteLength > MAX_HEADER_BYTES) {
          fail(new Error("invalid copilot response header"));
        }
        return;
      }
      const header = buffer.subarray(0, headerEnd).toString("ascii");
      const match = /(?:^|\r\n)content-length:\s*(\d+)\s*(?:\r\n|$)/i.exec(
        header,
      );
      if (!match) {
        fail(new Error("missing copilot response length"));
        return;
      }
      const length = Number(match[1]);
      if (
        !Number.isSafeInteger(length) ||
        length < 0 ||
        length > MAX_MESSAGE_BYTES
      ) {
        fail(new Error("invalid copilot response length"));
        return;
      }
      const messageStart = headerEnd + 4;
      const messageEnd = messageStart + length;
      if (buffer.byteLength < messageEnd) {
        return;
      }
      const body = buffer.subarray(messageStart, messageEnd).toString("utf8");
      buffer = buffer.subarray(messageEnd);
      let message;
      try {
        message = JSON.parse(body);
      } catch {
        fail(new Error("invalid copilot response"));
        return;
      }
      handleMessage(message);
    }
  };

  const sendRequest = (method, params) => {
    if (failure || exited || !child?.stdin || child.stdin.destroyed) {
      return Promise.reject(
        failure ?? new Error("copilot connection is not available"),
      );
    }
    return new Promise((resolve, reject) => {
      const id = nextId;
      nextId += 1;
      pending.set(id, { resolve, reject });
      try {
        writeFrame(child.stdin, {
          jsonrpc: "2.0",
          id,
          method,
          params,
        });
      } catch {
        pending.delete(id);
        reject(new Error("failed to write to copilot"));
      }
    });
  };

  const waitForExit = (timeoutMs) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.off("exit", onExit);
          resolve(false);
        }
      }, timeoutMs);
      const onExit = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(true);
        }
      };
      child.once("exit", onExit);
    });
  };

  const stopWithSignal = async (signal, graceMs) => {
    if (!child) {
      return;
    }
    try {
      if (signal === "stdin") {
        child.stdin?.end();
      } else {
        child.kill(signal);
      }
    } catch {
      // Process may have exited already.
    }
    if (await waitForExit(graceMs)) {
      return;
    }
    try {
      child.kill("SIGTERM");
    } catch {
      // Process may have exited already.
    }
    if (await waitForExit(TERMINATE_GRACE_MS)) {
      return;
    }
    try {
      child.kill("SIGKILL");
    } catch {
      // Process may have exited already.
    }
    await waitForExit(TERMINATE_GRACE_MS);
  };

  return {
    async start() {
      try {
        child = spawn(
          runtime.path,
          [...extraArgs, "--headless", "--no-auto-update", "--stdio"],
          {
            cwd: workingDirectory,
            env: runtimeEnv,
            stdio: ["pipe", "pipe", "pipe"],
          },
        );
      } catch {
        throw new Error("failed to start copilot");
      }
      child.on("error", () => {
        fail(new Error("copilot process failed"));
      });
      child.on("exit", () => {
        fail(new Error("copilot process exited"));
      });
      child.stdin.on("error", () => {
        fail(new Error("copilot stdin failed"));
      });
      child.stdout.on("error", () => {
        fail(new Error("copilot stdout failed"));
      });
      child.stdout.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        parseMessages();
      });
      // Drain stderr so the child never blocks; never expose it to the user.
      child.stderr.on("data", () => {});
      child.stderr.on("error", () => {});

      const connected = await sendRequest("connect", {
        supportedTaskKinds: ["agent", "client", "shell"],
      });
      if (
        !connected ||
        typeof connected !== "object" ||
        typeof connected.protocolVersion !== "number"
      ) {
        throw new Error("copilot handshake failed");
      }
    },
    async getStatus() {
      return sendRequest("status.get", {});
    },
    async getAuthStatus() {
      return sendRequest("auth.getStatus", {});
    },
    async stop() {
      await stopWithSignal("stdin", STOP_GRACE_MS);
    },
    async forceStop() {
      if (child && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process may have exited already.
        }
      }
      await waitForExit(TERMINATE_GRACE_MS);
    },
  };
}

function mapPreflightError(error) {
  if (error instanceof InstallerError) {
    return error;
  }
  switch (error?.code) {
    case "COPILOT_AUTH_REQUIRED":
      return new InstallerError(
        "COPILOT_AUTH_REQUIRED",
        "GitHub Copilot CLI is not signed in; run `copilot login` in this terminal, then rerun ./scripts/install-mac.sh",
      );
    case "COPILOT_PROTOCOL_ERROR":
      return new InstallerError(
        "COPILOT_PROTOCOL_UNSUPPORTED",
        "GitHub Copilot CLI does not support the required protocol; update it with `npm install -g @github/copilot`, then rerun ./scripts/install-mac.sh",
      );
    case "COPILOT_AUTH_TIMEOUT":
      return new InstallerError(
        "COPILOT_AUTH_TIMEOUT",
        "GitHub Copilot CLI login check timed out; verify `copilot --version` and rerun ./scripts/install-mac.sh",
      );
    case "COPILOT_CLI_PATH_INVALID":
    case "COPILOT_CLI_UNAVAILABLE":
      return new InstallerError(
        "COPILOT_NOT_FOUND",
        "GitHub Copilot CLI executable was not found; install it with `npm install -g @github/copilot` or set copilotPath",
      );
    default:
      return new InstallerError(
        "COPILOT_AUTH_FAILED",
        "GitHub Copilot CLI login check failed; run `copilot login` and verify `copilot --version`, then rerun ./scripts/install-mac.sh",
      );
  }
}

export async function checkCopilotAuthPreflight(copilotPath, options = {}) {
  try {
    return await checkCopilotAuthWithDeps(copilotPath, {
      verifyExecutable: verifyCopilotExecutable,
      createClient: (clientOptions) =>
        createPreflightClient(clientOptions, {
          spawn: options.spawn ?? spawnDefault,
        }),
      makeRuntimeConnection: (runtimeOptions) => runtimeOptions,
      makeTempDirectory: makePreflightTempDirectory,
      removeDirectory: removePreflightTempDirectory,
      sourceEnv: options.sourceEnv ?? process.env,
      timeoutMs: options.timeoutMs,
      stopTimeoutMs: options.stopTimeoutMs,
    });
  } catch (error) {
    throw mapPreflightError(error);
  }
}
