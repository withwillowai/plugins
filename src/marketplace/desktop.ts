/**
 * `willow-plugins marketplace add --client claude-desktop`, after the sign-in program is
 * installed: puts the marketplace in the settings Claude Desktop keeps for its
 * own model provider ("third-party inference"), and signs in.
 *
 * Claude reads those settings from `Claude-3p/configLibrary`: `_meta.json` names
 * the configuration in use. A company policy can override them; see
 * https://claude.com/docs/third-party/claude-desktop/mdm
 */
import { execFileSync } from "child_process"
import fs from "fs"
import os from "os"
import path from "path"
import { isDeepStrictEqual } from "util"
import { writeAtomically } from "./add.ts"
import { signedInToken, type SignInDeps } from "./signin.ts"

export interface DesktopDeps {
  /** Gives up root after a `sudo` run. False when there's no user to become. */
  becomeInvokingUser: () => boolean
  claudeDesktop: () => { dir: string; managedKeys: string[] }
}

/** Policy keys that leave the user's own settings in charge. */
const APP_BEHAVIOR_KEYS = new Set([
  "autoUpdaterEnforcementHours",
  "autoUpdaterIdleRestartHours",
  "builtinBrowserClientCertificateHosts",
  "claudeCodeProcessWrapperEnabled",
  "configRecheckIntervalMinutes",
  "deploymentLogo",
  "disableAutoUpdates",
  "disableConfigDeprecationWarnings",
  "disableWslSessions",
  "egressProxyPacUrl",
  "egressProxyUrl",
  "installedUpdateEnforcementEnabled",
  "installedUpdateEnforcementHours",
  "organizationAnnouncement",
  "relaunchEnforcementHours",
  "releaseChannel",
  "remoteFileDownloads",
  "sshHostProgramsPreinstalled",
  "updateViaUpdatesHost",
])

const say = (message: string) => process.stderr.write(`${message}\n`)

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** `installationPreference`: whether Claude installs the plugins by itself. */
export function desktopEntry(
  server: string,
  program: string,
  installationPreference: "auto_install" | "available" = "auto_install",
) {
  return {
    source: "url",
    // Claude Desktop refuses an address with a query, so this has no "?client=".
    url: `${server}/api/claude-marketplace/marketplace.json`,
    credentialKind: "credentialHelper",
    credentialHelper: program,
    installationPreference,
  }
}

export function claudeDesktopDir(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: string,
): string {
  if (platform === "darwin") {
    return path.posix.join(home, "Library", "Application Support", "Claude-3p")
  }
  if (platform === "win32") {
    const local = env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local")
    return path.win32.join(local, "Claude-3p")
  }
  const config = env.XDG_CONFIG_HOME || path.posix.join(home, ".config")
  return path.posix.join(config, "Claude-3p")
}

/** What a company policy sets beyond how the app itself behaves. */
export function policyKeys(keys: string[]): string[] {
  return [...new Set(keys)].filter((key) => !APP_BEHAVIOR_KEYS.has(key))
}

export function managedPolicyKeys(
  platform: NodeJS.Platform,
  username: string,
): string[] {
  const keys: string[] = []
  const run = (file: string, args: string[]) =>
    execFileSync(file, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
      windowsHide: true,
    })

  if (platform === "win32") {
    const system = process.env.SystemRoot || "C:\\Windows"
    const reg = path.win32.join(system, "System32", "reg.exe")
    for (const hive of ["HKLM", "HKCU"]) {
      try {
        const out = run(reg, ["query", `${hive}\\SOFTWARE\\Policies\\Claude`])
        for (const [, name] of out.matchAll(/^ {4}(\S+) +REG_/gm)) {
          keys.push(name!)
        }
      } catch {
        // no policy there
      }
    }
    return policyKeys(keys)
  }

  const managed = "/Library/Managed Preferences"
  const plist = "com.anthropic.claudefordesktop.plist"
  const files =
    platform === "darwin"
      ? [`${managed}/${plist}`, `${managed}/${username}/${plist}`]
      : ["/etc/claude-desktop/managed-settings.json"]
  for (const file of files) {
    if (!fs.existsSync(file)) continue
    try {
      const json =
        platform === "darwin"
          ? run("/usr/bin/plutil", ["-convert", "json", "-o", "-", file])
          : fs.readFileSync(file, "utf8")
      keys.push(...Object.keys(JSON.parse(json)))
    } catch {
      keys.push(`settings in ${file}`)
    }
  }
  return policyKeys(keys)
}

export function becomeInvokingUser(): boolean {
  if (process.getuid?.() !== 0) return true
  const uid = Number(process.env.SUDO_UID)
  const gid = Number(process.env.SUDO_GID)
  const user = process.env.SUDO_USER
  if (!uid || !gid || !user) return false
  // Missing from the types; Node has it wherever it has getuid.
  ;(
    process as unknown as { initgroups(user: string, group: number): void }
  ).initgroups(user, gid)
  process.setgid!(gid)
  process.setuid!(uid)
  process.env.HOME = os.userInfo().homedir
  delete process.env.XDG_CONFIG_HOME
  return true
}

type ConfigChange =
  | { status: "written" | "unchanged"; file: string }
  | { status: "not-set-up" }
  | { status: "invalid"; file: string; reason: string }

function readJson(file: string): unknown {
  // Windows editors may write a byte-order mark.
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""))
}

const withoutQuery = (address: unknown) => String(address).split(/[?#]/)[0]

/** Adds the marketplace to the configuration Claude Desktop is using. */
export function addToDesktopConfig(
  dir: string,
  entry: ReturnType<typeof desktopEntry>,
): ConfigChange {
  const library = path.join(dir, "configLibrary")
  const metaFile = path.join(library, "_meta.json")
  if (!fs.existsSync(metaFile)) return { status: "not-set-up" }
  let file = metaFile
  let config: unknown
  try {
    const meta = readJson(metaFile)
    const id = isObject(meta) ? meta.appliedId : undefined
    if (!id) return { status: "not-set-up" }
    if (typeof id !== "string" || !/^[\w-]+$/.test(id)) {
      return { status: "invalid", file, reason: "names no configuration" }
    }
    file = path.join(library, `${id}.json`)
    if (!fs.existsSync(file)) return { status: "not-set-up" }
    file = fs.realpathSync(file)
    config = readJson(file)
  } catch {
    return { status: "invalid", file, reason: "can't be read as JSON" }
  }
  if (!isObject(config)) {
    return { status: "invalid", file, reason: "isn't a JSON object" }
  }

  // Claude accepts a list, or the list written out as a string.
  const current = config.allowedPluginMarketplaces ?? []
  const asText = typeof current === "string"
  let list: unknown = current
  try {
    if (asText) list = JSON.parse(current || "[]")
  } catch {
    list = null
  }
  if (!Array.isArray(list)) {
    const reason = `has an "allowedPluginMarketplaces" that isn't a list`
    return { status: "invalid", file, reason }
  }

  const index = list.findIndex(
    (item) =>
      isObject(item) && withoutQuery(item.url) === withoutQuery(entry.url),
  )
  const next = { ...(index < 0 ? {} : (list[index] as object)), ...entry }
  if (isDeepStrictEqual(list[index], next)) {
    return { status: "unchanged", file }
  }
  const updated = [...list]
  updated[index < 0 ? list.length : index] = next
  config.allowedPluginMarketplaces = asText ? JSON.stringify(updated) : updated

  const mode = fs.statSync(file).mode & 0o777
  // The file can hold provider keys, so the copy is for this user only.
  writeAtomically(`${file}.willow-backup`, fs.readFileSync(file), 0o600)
  writeAtomically(file, `${JSON.stringify(config, null, 2)}\n`, mode)
  return { status: "written", file }
}

function deploymentMode(dir: string): unknown {
  try {
    const config = readJson(path.join(dir, "claude_desktop_config.json"))
    return isObject(config) ? config.deploymentMode : undefined
  } catch {
    return undefined
  }
}

export async function addToDesktop(
  server: string,
  program: string,
  deps: SignInDeps & DesktopDeps,
  available = false,
): Promise<number> {
  if (!deps.becomeInvokingUser()) {
    say(
      "Run this with sudo from your own account: Claude's settings belong to your user, not to root.",
    )
    return 1
  }
  const { dir, managedKeys } = deps.claudeDesktop()
  const entry = desktopEntry(
    server,
    program,
    available ? "available" : "auto_install",
  )
  const snippet = JSON.stringify(
    { allowedPluginMarketplaces: [entry] },
    null,
    2,
  )

  // Claude would ignore anything written here.
  if (managedKeys.length) {
    say(
      `Your company manages Claude's settings on this computer (${managedKeys.join(", ")}), so Claude ignores your own. Nothing was changed. Ask IT to add this:\n\n${snippet}`,
    )
    return 1
  }

  const change = addToDesktopConfig(dir, entry)
  if (change.status === "not-set-up") {
    say(
      `Claude Desktop isn't set up for your own model provider on this computer. Set that up in Claude first and run this again, or give IT this setting:\n\n${snippet}`,
    )
    return 1
  }
  if (change.status === "invalid") {
    say(
      `${change.file} ${change.reason}, so it was left as it is. Add this to Claude's settings yourself:\n\n${snippet}`,
    )
    return 1
  }
  deps.print(
    change.status === "written"
      ? `Added the marketplace to Claude Desktop's settings (${change.file})`
      : `The marketplace is already in Claude Desktop's settings (${change.file})`,
  )
  if (deploymentMode(dir) === "1p") {
    say(
      "Claude Desktop is set to sign in with claude.ai. The marketplace appears when you use it with your own model provider.",
    )
  }

  try {
    await signedInToken(server, deps)
  } catch (error) {
    say(
      `${(error as Error).message}\nClaude will ask you to sign in when it starts.`,
    )
  }
  const next = available
    ? "Then install your plugins from Plugins in Claude."
    : "Your plugins install automatically."
  deps.print(`Quit Claude Desktop completely and open it again. ${next}`)
  return 0
}
