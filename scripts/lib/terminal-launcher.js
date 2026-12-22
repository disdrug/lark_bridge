import { spawnSync } from "node:child_process";
import path from "node:path";

import { InstallerError } from "./common.js";

const ENV_COMMAND = "LARKBRIDGE_TERMINAL_INSTALL_COMMAND";
const CLOSE_DELAY_SECONDS = "0.4";

export function quoteShell(value) {
  if (
    typeof value !== "string" ||
    value.includes("\u0000")
  ) {
    throw new InstallerError(
      "TERMINAL_ARGUMENT_INVALID",
      "terminal install arguments are invalid",
    );
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function buildTerminalInstallCommand({
  repoRoot,
  installScript,
  closeScript,
  args = [],
}) {
  const installCommand = [
    quoteShell(installScript),
    ...args.map((arg) => quoteShell(arg)),
  ].join(" ");
  const closeFunction = [
    `__lb_close() {`,
    `if [ -n "$__lb_tty" ]; then`,
    `( sleep ${CLOSE_DELAY_SECONDS}; /usr/bin/osascript ${quoteShell(closeScript)} "$__lb_tty" >/dev/null 2>&1 ) >/dev/null 2>&1 &`,
    `disown 2>/dev/null || true;`,
    `fi;`,
    `}`,
  ].join(" ");
  const failureMessage =
    "printf '\\nInstallation incomplete (exit code %s). Fix the issue above and rerun; press Return to close this window.\\n' \"$__lb_status\"";
  const failureBranch = `${failureMessage}; read -r __lb_dummy; __lb_close; exit "$__lb_status"`;
  return [
    `cd ${quoteShell(repoRoot)} || exit 1`,
    `${installCommand}; __lb_status=$?`,
    `__lb_tty="$(tty 2>/dev/null || true)"`,
    closeFunction,
    `if [ "$__lb_status" -eq 0 ]; then __lb_close; exit 0; else ${failureBranch}; fi`,
  ].join("; ");
}

export function buildLaunchAppleScript() {
  return [
    'tell application "Terminal"',
    "  activate",
    `  do script (system attribute ${JSON.stringify(ENV_COMMAND)})`,
    "end tell",
  ].join("\n");
}

export function launchTerminalInstall({
  repoRoot,
  args = [],
  spawn = spawnSync,
  env = process.env,
  platform = process.platform,
  osascriptPath = "/usr/bin/osascript",
} = {}) {
  if (platform !== "darwin") {
    throw new InstallerError(
      "PLATFORM_UNSUPPORTED",
      "this installer must run on macOS",
    );
  }
  const installScript = path.join(repoRoot, "scripts", "install-mac.sh");
  const closeScript = path.join(
    repoRoot,
    "scripts",
    "lib",
    "close-terminal-tab.applescript",
  );
  const command = buildTerminalInstallCommand({
    repoRoot,
    installScript,
    closeScript,
    args,
  });
  const result = spawn(
    osascriptPath,
    ["-e", buildLaunchAppleScript()],
    {
      env: { ...env, [ENV_COMMAND]: command },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
    },
  );
  if (result.error || result.status !== 0) {
    throw new InstallerError(
      "TERMINAL_LAUNCH_FAILED",
      "failed to open Terminal for interactive installation",
    );
  }
  return { launched: true };
}
