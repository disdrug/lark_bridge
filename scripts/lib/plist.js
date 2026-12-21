import { InstallerError } from "./common.js";

const XML_CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/;

export function xmlEscape(value, field) {
  if (typeof value !== "string" || value.length === 0) {
    throw new InstallerError(
      "PLIST_VALUE_INVALID",
      `LaunchAgent ${field} must be a non-empty string`,
    );
  }
  if (XML_CONTROL_PATTERN.test(value)) {
    throw new InstallerError(
      "PLIST_VALUE_INVALID",
      `LaunchAgent ${field} contains invalid control characters`,
    );
  }
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function stringEntry(key, value) {
  return `    <key>${xmlEscape(key, "key")}</key>\n    <string>${xmlEscape(value, key)}</string>`;
}

export function renderLaunchAgentPlist({
  label,
  nodePath,
  entryPath,
  configPath,
  appDir,
  homeDir,
  userName = "user",
  logName = userName,
  pathEnv,
  lang = "en_US.UTF-8",
  stdoutLogPath,
  stderrLogPath,
}) {
  for (const [field, value] of Object.entries({
    label,
    nodePath,
    entryPath,
    configPath,
    appDir,
    homeDir,
    pathEnv,
    stdoutLogPath,
    stderrLogPath,
  })) {
    if (typeof value !== "string" || value.length === 0) {
      throw new InstallerError(
        "PLIST_VALUE_INVALID",
        `LaunchAgent ${field} must be specified`,
      );
    }
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${xmlEscape(label, "label")}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${xmlEscape(nodePath, "nodePath")}</string>
        <string>${xmlEscape(entryPath, "entryPath")}</string>
        <string>--config</string>
        <string>${xmlEscape(configPath, "configPath")}</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${xmlEscape(appDir, "appDir")}</string>
    <key>EnvironmentVariables</key>
    <dict>
${stringEntry("HOME", homeDir)}
${stringEntry("USER", userName)}
${stringEntry("LOGNAME", logName)}
${stringEntry("PATH", pathEnv)}
${stringEntry("LANG", lang)}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
        <key>SuccessfulExit</key>
        <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>ProcessType</key>
    <string>Background</string>
    <key>LimitLoadToSessionType</key>
    <string>Aqua</string>
    <key>Umask</key>
    <integer>63</integer>
    <key>StandardOutPath</key>
    <string>${xmlEscape(stdoutLogPath, "stdoutLogPath")}</string>
    <key>StandardErrorPath</key>
    <string>${xmlEscape(stderrLogPath, "stderrLogPath")}</string>
</dict>
</plist>
`;
}
