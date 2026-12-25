#!/usr/bin/env node

import path from "node:path";
import os from "node:os";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";

import {
  InstallerError,
  LABEL,
  MIN_NODE_VERSION,
  assertNodeVersion,
  assertNotRoot,
  copilotUnavailableMessage,
  createLayout,
  resolveCopilotExecutables,
  resolveExecutable,
  verifyExecutableRuns,
} from "./lib/common.js";
import { checkCopilotAuthPreflight } from "./lib/copilot-preflight.js";
import {
  install,
  lstatOrNull,
  recoverInterruptedInstall,
  selectUsableCopilot,
  toConfigErrorMessage,
  uninstall,
} from "./lib/installer.js";
import { collectStatus } from "./lib/status.js";
import { launchTerminalInstall } from "./lib/terminal-launcher.js";
import { detectOfflinePackage } from "./lib/offline.js";
import { documentReadStatus, ensureLarkCli } from "./lib/lark-cli.js";
import { loadConfig } from "../src/config.js";
import { createLarkDocumentReader } from "../src/lark-document.js";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..");

export function parseCliArgs(args) {
  if (args.length === 0) {
    return { command: "install" };
  }
  if (args.length === 1 && args[0] === "reset") {
    return { command: "install", reset: true };
  }
  if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
    return { command: "help" };
  }
  if (args.length === 1 && args[0] === "--status") {
    return { command: "status" };
  }
  if (args.length === 1 && args[0] === "--upgrade") {
    return { command: "upgrade" };
  }
  if (args.length === 1 && args[0] === "--terminal") {
    return { command: "terminal" };
  }
  if (args.length === 2 && args[0] === "--lark-doc") {
    return { command: "lark-doc", document: args[1] };
  }
  if (args.length === 2 && args[0] === "--config") {
    const configPath = args[1];
    if (
      typeof configPath !== "string" ||
      !path.posix.isAbsolute(configPath) ||
      /[\u0000-\u001f\u007f]/.test(configPath)
    ) {
      throw new InstallerError(
        "CONFIG_ARGUMENT_INVALID",
        "--config requires an absolute file path",
      );
    }
    return { command: "install", configPath };
  }
  if (
    (args.length === 1 && args[0] === "--uninstall") ||
    (args.length === 2 &&
      ((args[0] === "--uninstall" && args[1] === "--purge") ||
        (args[0] === "--purge" && args[1] === "--uninstall")))
  ) {
    return {
      command: "uninstall",
      purge: args.includes("--purge"),
    };
  }
  throw new InstallerError(
    "ARGUMENT_INVALID",
    "unsupported arguments; run with --help for usage",
  );
}

function printHelp() {
  process.stdout.write(
    [
      "Usage:",
      "  ./scripts/install-mac.sh",
      "  ./scripts/install-mac.sh reset",
      "  ./scripts/install-mac.sh --config <absolute-config-path>",
      "  ./scripts/install-mac.sh --upgrade",
      "  ./scripts/install-mac.sh --status",
      "  ./scripts/install-mac.sh --terminal",
      "  ./scripts/install-mac.sh --lark-doc <docx-or-wiki-url-or-token>",
      "  ./scripts/install-mac.sh --uninstall [--purge]",
      "",
      `Requires macOS and Node.js >=${MIN_NODE_VERSION}.`,
      "Secrets are accepted only through hidden interactive input or a config file path.",
      "--lark-doc reads one document using official lark-cli and the existing Bridge configuration.",
      "--upgrade updates the existing configured installation without prompting.",
      "--terminal opens the interactive installer in Terminal and closes the window on success.",
      "Interactive install checks Copilot CLI login before asking for Feishu app secrets.",
      "A fresh install does not ask for open_id; the first valid private-chat user is bound automatically.",
      "Offline packages use bundled Node.js and dependencies; an external system Copilot CLI is still required.",
      "First install then asks whether to use a specified Copilot working directory [Y/n].",
      "Answer n to use the private Application Support workspace root.",
      "",
    ].join("\n"),
  );
}

function requireTerminal() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new InstallerError(
      "TTY_REQUIRED",
      "interactive install requires a terminal; use --config <absolute-config-path>",
    );
  }
}

async function askLine(promptText) {
  const readline = createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: true,
  });
  try {
    return await readline.question(promptText);
  } finally {
    readline.close();
  }
}

async function askHidden(promptText) {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    const output = process.stdout;
    const previousRaw = Boolean(input.isRaw);
    let value = "";
    let settled = false;

    const cleanup = () => {
      input.off("data", onData);
      input.setRawMode(previousRaw);
      input.pause();
    };
    const finish = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      output.write("\n");
      if (error) {
        reject(error);
      } else {
        resolve(value);
      }
    };
    const onData = (chunk) => {
      for (const character of String(chunk)) {
        const code = character.codePointAt(0);
        if (code === 0x03 || code === 0x04) {
          finish(
            new InstallerError(
              "INSTALL_CANCELLED",
              "installation was cancelled",
            ),
          );
          return;
        }
        if (code === 0x0d || code === 0x0a) {
          finish();
          return;
        }
        if (code === 0x7f || code === 0x08) {
          value = Array.from(value).slice(0, -1).join("");
          continue;
        }
        if (code >= 0x20) {
          value += character;
        }
      }
    };

    output.write(promptText);
    input.setEncoding("utf8");
    input.setRawMode(true);
    input.resume();
    input.on("data", onData);
  });
}

function expandHome(value, homeDir) {
  if (value === "~") {
    return homeDir;
  }
  if (value.startsWith("~/")) {
    return path.posix.join(homeDir, value.slice(2));
  }
  return value;
}

export function parseWorkspaceChoice(answer) {
  if (typeof answer !== "string") return null;
  const normalized = answer.trim().toLowerCase();
  if (normalized === "" || normalized === "y" || normalized === "yes") {
    return true;
  }
  if (normalized === "n" || normalized === "no") {
    return false;
  }
  return null;
}

export async function promptWorkspaceEnabled(ask = askLine) {
  let workspaceEnabled = null;
  let prompt = "使用指定的 Copilot 工作区？[Y/n] ";
  while (workspaceEnabled === null) {
    workspaceEnabled = parseWorkspaceChoice(await ask(prompt));
    if (workspaceEnabled === null) {
      prompt = "请输入 Y 或 n: ";
    }
  }
  return workspaceEnabled;
}

export async function promptCopilotCliPath(ask = askLine) {
  const answer = (
    await ask("Copilot CLI absolute path (blank to auto-detect): ")
  ).trim();
  return answer || null;
}

export async function promptIdentity({
  ask = askLine,
  askSecret = askHidden,
} = {}) {
  const appId = (await ask("Feishu/Lark app ID: ")).trim();
  const appSecret = await askSecret("Feishu/Lark app secret (hidden): ");
  return { appId, appSecret };
}

export async function collectInteractiveConfig(
  layout,
  {
    copilotPath,
    ask = askLine,
    askSecret = askHidden,
    askWorkspace = promptWorkspaceEnabled,
  } = {},
) {
  const identity = await promptIdentity({ ask, askSecret });
  const workspaceEnabled = await askWorkspace(ask);

  const raw = { ...identity, workspaceEnabled };
  if (workspaceEnabled) {
    const workspaceAnswer = (
      await ask(`Dedicated workspace [${layout.defaultWorkspace}]: `)
    ).trim();
    raw.workspace = expandHome(
      workspaceAnswer || layout.defaultWorkspace,
      layout.homeDir,
    );
  }
  if (copilotPath !== undefined) {
    raw.copilotPath = copilotPath;
  }
  return raw;
}

export async function prepareInteractiveConfig({
  layout,
  env = process.env,
  pathImpl = path.posix,
  ask = askLine,
  askSecret = askHidden,
  askWorkspace = promptWorkspaceEnabled,
  resolveSuppliedExecutable = (candidate) =>
    resolveExecutable(candidate, pathImpl),
  resolveAutoCopilot = null,
  resolveAutoCopilots = null,
  verifyCli = verifyExecutableRuns,
  preflightCopilotAuth = (copilotPath, options = {}) =>
    checkCopilotAuthPreflight(copilotPath, {
      sourceEnv: options.sourceEnv ?? env,
    }),
  onPreflightSuccess = () => {},
  nodePath = process.execPath,
} = {}) {
  const systemCandidates = async () => {
    let paths = [];
    if (typeof resolveAutoCopilots === "function") {
      paths = [...(await resolveAutoCopilots())];
    } else if (typeof resolveAutoCopilot === "function") {
      try {
        paths = [resolveAutoCopilot()];
      } catch (error) {
        if (error instanceof InstallerError && error.code === "COPILOT_NOT_FOUND") {
          paths = [];
        } else {
          throw error;
        }
      }
    } else {
      paths = resolveCopilotExecutables({ env, pathImpl, layout });
    }
    return paths.map((candidatePath) => ({
      sourcePath: candidatePath,
      runtimePath: candidatePath,
      configuredPath: candidatePath,
      explicit: false,
    }));
  };
  let candidates;
  const copilotAnswer = await promptCopilotCliPath(ask);
  if (copilotAnswer) {
    let resolvedPath;
    try {
      resolvedPath = resolveSuppliedExecutable(
        expandHome(copilotAnswer, layout.homeDir),
      );
    } catch {
      throw new InstallerError(
        "COPILOT_NOT_FOUND",
        copilotUnavailableMessage(
          "configured GitHub Copilot CLI was not found or is not executable",
        ),
      );
    }
    candidates = [
      {
        sourcePath: resolvedPath,
        runtimePath: resolvedPath,
        configuredPath: resolvedPath,
        explicit: true,
      },
    ];
  } else {
    candidates = await systemCandidates();
  }
  const selected = await selectUsableCopilot(candidates, {
    env,
    layout,
    pathImpl,
    nodePath,
    verifyCli,
    preflightCopilotAuth,
  });
  await onPreflightSuccess({
    copilotPath: selected.configuredPath,
    auth: selected.auth,
  });
  return collectInteractiveConfig(layout, {
    copilotPath: selected.configuredPath,
    ask,
    askSecret,
    askWorkspace,
  });
}

export async function readBridgeDocumentWithCli({ layout, document, env = process.env,
  load = loadConfig, createReader = createLarkDocumentReader }) {
  const config = await load(layout.configPath);
  return createReader({
    config, stateDirectory: layout.stateDir, env,
    platform: 'darwin', allowCliOnMac: true, cliHome: layout.homeDir,
  })(document);
}

async function runMain(args) {
  const parsed = parseCliArgs(args);
  if (parsed.command === "help") {
    printHelp();
    return;
  }
  if (process.platform !== "darwin") {
    throw new InstallerError(
      "PLATFORM_UNSUPPORTED",
      "this installer must run on macOS",
    );
  }
  assertNodeVersion(process.versions.node);
  const uid =
    typeof process.geteuid === "function" ? process.geteuid() : null;
  assertNotRoot(uid);
  const layout = createLayout(os.homedir(), { pathImpl: path.posix });

  if (parsed.command === "lark-doc") {
    const result = await readBridgeDocumentWithCli({ layout, document: parsed.document });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (parsed.command === "status") {
    const statusOptions = {
      layout,
      repoRoot: REPO_ROOT,
      uid,
      posixSecurity: true,
    };
    const result = await collectStatus(statusOptions);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.exitCode;
    return;
  }

  if (parsed.command === "uninstall") {
    const result = await uninstall({
      layout,
      purge: parsed.purge,
      uid,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  if (parsed.command === "terminal") {
    launchTerminalInstall({ repoRoot: REPO_ROOT });
    process.stdout.write(
      "已打开终端窗口，请在该窗口中完成配置；安装成功后窗口会自动关闭，失败时窗口会保留并给出提示。\n",
    );
    return;
  }

  const offline = await detectOfflinePackage(REPO_ROOT, {
    requireBundledNode: true,
  });
  await recoverInterruptedInstall(layout, { uid });
  const existingConfig = await lstatOrNull(layout.configPath);
  let configMode;
  if (parsed.configPath) {
    configMode = { type: "file", path: parsed.configPath };
  } else if (!parsed.reset && existingConfig) {
    configMode = { type: "preserve" };
  } else if (parsed.command === "upgrade") {
    throw new InstallerError(
      "UPGRADE_CONFIG_MISSING",
      "existing config.json is required for --upgrade; complete initial setup first",
    );
  } else {
    requireTerminal();
    const raw = await prepareInteractiveConfig({
      layout,
      nodePath: offline?.nodePath ?? process.execPath,
      onPreflightSuccess: ({ auth }) => {
        const version =
          typeof auth?.version === "string" ? ` (${auth.version})` : "";
        process.stdout.write(
          `GitHub Copilot CLI 已登录${version}，继续配置飞书应用。\n`,
        );
      },
    });
    configMode = { type: "object", raw };
  }

  const result = await install({
    repoRoot: REPO_ROOT,
    layout,
    configMode,
    env: process.env,
    pathImpl: path.posix,
    uid,
    posixSecurity: true,
    offline,
  });
  let larkCli;
  try {
    larkCli = await ensureLarkCli({ layout, env: process.env });
  } catch {
    larkCli = { status: "unavailable", reason: "install_failed" };
  }
  const documentRead = documentReadStatus(larkCli);
  if (larkCli.status === "unavailable") {
    process.stderr.write(
      documentRead.status === "available"
        ? "官方飞书 CLI 暂不可用；Bridge 已安装，云文档读取将使用飞书开放平台接口。\n"
        : "飞书文档读取暂不可用；Bridge 已安装。请检查 npm、网络和飞书 CLI，稍后重新运行安装命令。\n",
    );
  }
  process.stdout.write(
    `${JSON.stringify({
      installed: true,
      version: result.version,
      configUpdated: result.configUpdated,
      serverRestarted: result.serverRestarted,
      larkCli,
      documentRead,
    })}\n`,
  );
}

const invokedDirectly =
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (invokedDirectly) {
  runMain(process.argv.slice(2)).catch((error) => {
    const message =
      error?.name === "ConfigError" || error instanceof InstallerError
        ? toConfigErrorMessage(error)
        : "INTERNAL_ERROR: operation failed";
    process.stderr.write(`Error: ${message}\n`);
    process.exitCode = 1;
  });
}
