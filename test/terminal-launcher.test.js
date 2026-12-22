import assert from "node:assert/strict";
import test from "node:test";

import { InstallerError } from "../scripts/lib/common.js";
import {
  buildLaunchAppleScript,
  buildTerminalInstallCommand,
  launchTerminalInstall,
  quoteShell,
} from "../scripts/lib/terminal-launcher.js";

test("quoteShell safely single-quotes paths containing spaces and quotes", () => {
  assert.equal(quoteShell("/Users/a b/c"), "'/Users/a b/c'");
  assert.equal(quoteShell("it's"), "'it'\\''s'");
  assert.throws(
    () => quoteShell("bad\u0000value"),
    (error) =>
      error instanceof InstallerError &&
      error.code === "TERMINAL_ARGUMENT_INVALID",
  );
});

test("terminal install command closes the window on success and waits on failure", () => {
  const command = buildTerminalInstallCommand({
    repoRoot: "/Users/a b/lark's bridge",
    installScript: "/Users/a b/lark's bridge/scripts/install-mac.sh",
    closeScript: "/Users/a b/lark's bridge/scripts/lib/close-terminal-tab.applescript",
    args: ["--config", "/tmp/cfg path.json"],
  });
  assert.match(command, /^cd '\/Users\/a b\/lark'\\''s bridge' \|\| exit 1; /u);
  assert.match(command, /'\/Users\/a b\/lark'\\''s bridge\/scripts\/install-mac\.sh' '--config' '\/tmp\/cfg path\.json'; __lb_status=\$\?/u);
  assert.match(command, /__lb_tty="\$\(tty 2>\/dev\/null \|\| true\)"/u);
  assert.match(command, /close-terminal-tab\.applescript/u);
  assert.match(command, /__lb_tty="\$\(tty 2>\/dev\/null \|\| true\)"; __lb_close\(\) \{/u);
  assert.match(command, /disown 2>\/dev\/null \|\| true; fi; \}; if /u);
  assert.match(command, /if \[ "\$__lb_status" -eq 0 \]; then __lb_close; exit 0; else /u);
  assert.match(command, /Installation incomplete \(exit code %s\)/u);
  assert.match(command, /read -r __lb_dummy; __lb_close; exit "\$__lb_status"/u);
});

test("launch AppleScript reads the command from the environment", () => {
  const script = buildLaunchAppleScript();
  assert.match(script, /tell application "Terminal"/u);
  assert.match(script, /LARKBRIDGE_TERMINAL_INSTALL_COMMAND/u);
  assert.match(script, /do script/u);
});

test("launchTerminalInstall invokes osascript with the composed installer command", () => {
  let captured = null;
  const result = launchTerminalInstall({
    repoRoot: "/Users/alice/lark_bridge",
    platform: "darwin",
    env: { PATH: "/usr/bin", SENTINEL: "must-not-be-removed" },
    spawn: (command, args, options) => {
      captured = { command, args, options };
      return { status: 0 };
    },
  });
  assert.deepEqual(result, { launched: true });
  assert.equal(captured.command, "/usr/bin/osascript");
  assert.equal(captured.args.length, 2);
  assert.equal(captured.args[0], "-e");
  assert.match(captured.args[1], /Terminal/u);
  assert.equal(captured.options.env.SENTINEL, "must-not-be-removed");
  const terminalCommand =
    captured.options.env.LARKBRIDGE_TERMINAL_INSTALL_COMMAND;
  assert.match(terminalCommand, /\/Users\/alice\/lark_bridge/u);
  assert.match(terminalCommand, /scripts\/install-mac\.sh/u);
});

test("launchTerminalInstall reports a safe failure when Terminal cannot be opened", () => {
  assert.throws(
    () =>
      launchTerminalInstall({
        repoRoot: "/Users/alice/lark_bridge",
        platform: "darwin",
        spawn: () => ({ status: 1 }),
      }),
    (error) =>
      error instanceof InstallerError &&
      error.code === "TERMINAL_LAUNCH_FAILED",
  );
});
