/**
 * The `marketplace` command.
 *
 * `add` sets up Claude Code (add.ts) or Claude Desktop (desktop.ts), and Codex or Copilot, or with
 * `--repo` any of them from a marketplace kept in git (git.ts). `token`, `login` and `logout`
 * sign in from this package (signin.ts), which is what Claude Code
 * runs. `install` and `uninstall` manage
 * `willow-claude-marketplace`, the program Claude Desktop runs. It's released
 * with the Willow device scanner, so the download is checked the way the scanner
 * checks its own updates: a signed manifest, then the sha256.
 */
import { execFile } from "child_process"
import crypto from "crypto"
import fs from "fs"
import os from "os"
import path from "path"
import { promisify } from "util"
import {
  addMarketplace,
  isName,
  settingsSnippet,
  writeAtomically,
} from "./add.ts"
import {
  addGitMarketplace,
  addSignInMarketplace,
  appCodexPaths,
  GIT_CLIENTS,
  isRepo,
  type GitClient,
  type SignInGitClient,
} from "./git.ts"
import { removeGitSignIn } from "./git-signin.ts"
import {
  addToDesktop,
  claudeDesktopDir,
  desktopEntry,
  managedPolicyKeys,
  becomeInvokingUser,
  type DesktopDeps,
} from "./desktop.ts"
import {
  npxCommand,
  openBrowser,
  runSignIn,
  startLoginProcess,
  gitCredential,
  type SignInCommand,
  type SignInDeps,
} from "./signin.ts"

export const MARKETPLACE_USAGE = `Usage: willow-plugins marketplace <command> (--org <slug> | --base-url <url>)

In one command:
  add        Sign in, add the marketplace to your Claude Code settings and,
             with --plugin <name>, install that plugin.
  add --client claude-desktop
             Claude Desktop on your own model provider: install the sign-in
             program, add the marketplace to Claude's settings and sign in.
             Run with sudo, or add --user to install for you only.
             --available: plugins are installed by hand in Claude.
  add --client codex|github-copilot
             The same marketplace for Codex or GitHub Copilot CLI: sign in,
             let git use that sign-in and, with --plugin <name>, install it.

From your company's git repository:
  add --repo <owner/repo or https URL> --client <client> --plugin <name>
             Add the repository to Claude Code, Codex or GitHub Copilot CLI
             and install the plugin. <client> is claude-code, codex or
             github-copilot. Uses your own git access; needs no --org.

Sign-in, with nothing to install (Claude Code):
  token      Print the headers for your Willow plugin marketplace as JSON.
             Never waits: when signed out it opens the browser and exits 1.
  login      Sign in in the browser and wait until it's done.
  logout     Delete this sign-in.

Sign-in program (Claude Desktop):
  install    Install Willow's sign-in program and print the Claude settings.
             Add --user to install it for you only, without admin rights.
  uninstall  Remove the program and its settings file. Takes --user too.

--base-url is your Willow portal, for example https://acme.withwillow.ai.
ORG and BASE_URL are read from the environment when the flags are omitted.`

const PROGRAM = "willow-claude-marketplace"
const SETTINGS_FILE = `${PROGRAM}.json`
const METADATA_TIMEOUT_MS = 30 * 1000
const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000

export interface MarketplaceDeps extends SignInDeps, DesktopDeps {
  manifestUrl: string
  /** Base64 Ed25519 key that the manifest must be signed with. */
  publicKey: string
  platform: NodeJS.Platform
  arch: string
  systemDir: string
  userDir: string
  /** Who must own a system-wide install on macOS and Linux. */
  adminUid: number
  /** Where a desktop app keeps its own `codex`. */
  codexApps: string[]
}

/** Where the program goes, system-wide or for the current user. */
export function installDir(
  user: boolean,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  if (platform !== "win32") {
    return user ? path.posix.join(home, ".willow", "bin") : "/usr/local/willow"
  }
  if (user) {
    const local = env.LOCALAPPDATA || path.win32.join(home, "AppData", "Local")
    return path.win32.join(local, "Willow", "bin")
  }
  // ProgramW6432 is the real Program Files when Node is 32-bit.
  const programFiles =
    env.ProgramW6432 || env.ProgramFiles || "C:\\Program Files"
  return path.win32.join(programFiles, "Willow")
}

function defaultDeps(): MarketplaceDeps {
  return {
    print: (text) => void process.stdout.write(`${text}\n`),
    openBrowser,
    startLoginProcess,
    manifestUrl: "https://willow-scan.withwillow.ai/latest.json",
    // updateSigningPublicKeyB64 in the scanner's updater.go
    publicKey: "lysxOxU5A54evg3Zb6AAtFtGOhL2pYQ2/JzeudejdQY=",
    platform: process.platform,
    arch: process.arch,
    systemDir: installDir(false, process.platform),
    userDir: installDir(true, process.platform),
    adminUid: 0,
    codexApps: appCodexPaths(),
    becomeInvokingUser,
    // Read after becomeInvokingUser, so they are the user's and not root's.
    claudeDesktop: () => ({
      dir: claudeDesktopDir(process.platform, process.env, os.homedir()),
      managedKeys: managedPolicyKeys(process.platform, os.userInfo().username),
    }),
  }
}

type MarketplaceArgs =
  | { command: "install"; server: string; user: boolean }
  | { command: "uninstall"; user: boolean }
  | { command: "add"; server: string; plugin?: string }
  | {
      command: "add-signin"
      server: string
      client: SignInGitClient
      plugin?: string
    }
  | { command: "git-credential"; server: string; operation: string }
  | {
      command: "add-git"
      client: GitClient
      repo: string
      plugin?: string
      marketplace?: string
    }
  | {
      command: "add-desktop"
      server: string
      user: boolean
      available: boolean
    }
  | { command: SignInCommand; server: string }

const COMMANDS = [
  "add",
  "token",
  "login",
  "logout",
  "install",
  "uninstall",
] as const

const isLoopback = (url: URL) =>
  url.hostname === "localhost" ||
  url.hostname === "[::1]" ||
  /^127(\.\d+){3}$/.test(url.hostname)

/** Parses the arguments after `marketplace`. */
export function parseMarketplaceArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): MarketplaceArgs | { error: string } {
  const [name, ...rest] = argv
  // git runs this one, with what it wants done as the last argument.
  if (name === "git-credential") {
    const [flag, address, operation, ...extra] = rest
    if (flag !== "--base-url" || !address || !operation || extra.length) {
      return { error: "git-credential is for git to run" }
    }
    const parsed = parseMarketplaceArgs(["login", "--base-url", address], env)
    return "error" in parsed
      ? parsed
      : {
          command: "git-credential",
          server: (parsed as { server: string }).server,
          operation,
        }
  }
  const command = COMMANDS.find((candidate) => candidate === name)
  if (!command) {
    return {
      error: name
        ? `Unknown marketplace command "${name}"`
        : "Missing marketplace command",
    }
  }
  const installer = command === "install" || command === "uninstall"

  let org = env.ORG
  let baseUrl = env.BASE_URL
  let user = false
  let available = false
  let plugin: string | undefined
  let client = "claude-code"
  let repo: string | undefined
  let marketplace: string | undefined
  let portalFlag: string | undefined
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!
    if (arg === "--user" && (installer || command === "add")) {
      user = true
      continue
    }
    if (arg === "--available" && command === "add") {
      available = true
      continue
    }
    const eq = arg.indexOf("=")
    const flag = eq === -1 ? arg : arg.slice(0, eq)
    const isPlugin = flag === "--plugin" && command === "add"
    const isClient = flag === "--client" && command === "add"
    const isRepoFlag = flag === "--repo" && command === "add"
    const isPortal = flag === "--org" || flag === "--base-url"
    if (!isPortal && !isPlugin && !isClient && !isRepoFlag) {
      return { error: `Unknown option "${arg}"` }
    }
    if (isPortal) portalFlag = flag
    const value = eq === -1 ? rest[++i] : arg.slice(eq + 1)
    if (!value || value.startsWith("--")) {
      return { error: `Missing value for ${flag}` }
    }
    if (isClient) {
      if (value !== "claude-desktop" && !GIT_CLIENTS.includes(value)) {
        return {
          error: `--client is claude-code, claude-desktop, codex or github-copilot`,
        }
      }
      client = value
    } else if (isRepoFlag) {
      if (!isRepo(value)) {
        return { error: "--repo is owner/repo or an https git URL" }
      }
      repo = value
    } else if (isPlugin) {
      const [name, at, ...extra] = value.split("@")
      if (!isName(name) || (at !== undefined && !isName(at)) || extra.length) {
        return { error: `"${value}" is not a plugin name` }
      }
      plugin = name
      marketplace = at
    } else if (flag === "--org") {
      org = value
      baseUrl = undefined
    } else baseUrl = value
  }
  if (command === "uninstall") return { command, user }
  if (repo) {
    if (client === "claude-desktop") {
      return { error: "--repo doesn't go with --client claude-desktop" }
    }
    if (user || available) {
      return {
        error: `${user ? "--user" : "--available"} goes with --client claude-desktop`,
      }
    }
    if (portalFlag) return { error: `--repo doesn't take ${portalFlag}` }
    return {
      command: "add-git",
      client: client as GitClient,
      repo,
      plugin,
      marketplace,
    }
  }
  if (marketplace) {
    return { error: "--plugin <name>@<marketplace> goes with --repo" }
  }
  if (client === "claude-desktop" && plugin) {
    return { error: "Claude Desktop installs every plugin; leave out --plugin" }
  }
  if (client === "claude-code" && available) {
    return { error: "--available goes with --client claude-desktop" }
  }
  if (command === "add" && client === "claude-code" && user) {
    return { error: "--user goes with --client claude-desktop" }
  }

  const address = baseUrl || (org ? `https://${org}.mcp-s.com` : "")
  if (!address) return { error: "Set --org or --base-url" }

  let url: URL
  try {
    url = new URL(address)
  } catch {
    return { error: `"${address}" is not a URL` }
  }
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && isLoopback(url))
  ) {
    return { error: "The Willow address must use https" }
  }
  // The address ends up in a command that a shell runs.
  if (!/^([a-z0-9._-]+|\[[0-9a-f:.]+\])$/.test(url.hostname)) {
    return { error: `"${address}" is not a Willow address` }
  }
  const server = url.origin
  if (command === "install") return { command, server, user }
  if (
    command === "add" &&
    (client === "codex" || client === "github-copilot")
  ) {
    if (user || available) {
      return {
        error: `${user ? "--user" : "--available"} goes with --client claude-desktop`,
      }
    }
    return { command: "add-signin", server, client, plugin }
  }
  if (command === "add") {
    return client === "claude-desktop"
      ? { command: "add-desktop", server, user, available }
      : { command, server, plugin }
  }
  return { command, server }
}

/** The manifest's name for this computer's build. */
export function artifactKey(platform: NodeJS.Platform, arch: string): string {
  if (platform === "darwin") return "marketplace-helper-darwin"
  const os = { linux: "linux", win32: "windows" }[platform as string]
  const cpu = { x64: "amd64", arm64: "arm64" }[arch]
  if (!os || !cpu) {
    throw new Error(`There is no sign-in program for ${platform} ${arch}`)
  }
  return `marketplace-helper-${os}-${cpu}`
}

async function download(url: string, timeoutMs: number) {
  let response: Response
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    if (response.ok) {
      return {
        url: new URL(response.url),
        body: Buffer.from(await response.arrayBuffer()),
      }
    }
  } catch (error) {
    const { message, cause } = error as Error & { cause?: Error }
    throw new Error(`Couldn't download ${url}: ${cause?.message || message}`)
  }
  throw new Error(`Couldn't download ${url}: status ${response.status}`)
}

interface Manifest {
  version?: string
  artifacts?: Record<string, { url?: string; sha256?: string }>
}

/** Nothing in the manifest is read until its signature checks out. */
async function fetchManifest(deps: MarketplaceDeps): Promise<Manifest> {
  const { body } = await download(deps.manifestUrl, METADATA_TIMEOUT_MS)
  const signature = await download(
    `${deps.manifestUrl}.sig`,
    METADATA_TIMEOUT_MS,
  )
  const key = crypto.createPublicKey({
    format: "jwk",
    key: {
      kty: "OKP",
      crv: "Ed25519",
      x: Buffer.from(deps.publicKey, "base64").toString("base64url"),
    },
  })
  const bytes = Buffer.from(signature.body.toString("utf8").trim(), "base64")
  if (!crypto.verify(null, body, key, bytes)) {
    throw new Error("The release manifest's signature is not valid")
  }
  return JSON.parse(body.toString("utf8"))
}

async function downloadProgram(
  artifact: { url: string; sha256?: string },
  deps: MarketplaceDeps,
): Promise<Buffer> {
  // Plain http is only for a release server on this computer (tests).
  const localReleases = new URL(deps.manifestUrl).protocol === "http:"
  const requireHttps = (url: URL) => {
    if (url.protocol === "https:") return
    if (localReleases && isLoopback(url)) return
    throw new Error("The sign-in program's download address must use https")
  }
  requireHttps(new URL(artifact.url))
  const { url, body } = await download(artifact.url, DOWNLOAD_TIMEOUT_MS)
  requireHttps(url) // after redirects

  const sha256 = crypto.createHash("sha256").update(body).digest("hex")
  if (sha256 !== artifact.sha256?.toLowerCase()) {
    throw new Error("The downloaded sign-in program doesn't match its sha256")
  }
  return body
}

function isOlder(version: string, than: string): boolean {
  const parts = (value: string) =>
    value
      .replace(/^v/, "")
      .split(".")
      .map((part) => parseInt(part, 10) || 0)
  const [a, b] = [parts(version), parts(than)]
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0)
  }
  return false
}

const adminOnly = (file: string, deps: MarketplaceDeps) =>
  [path.dirname(file), file].every((entry) => {
    const stat = fs.lstatSync(entry)
    return stat.uid === deps.adminUid && !(stat.mode & 0o022)
  })

/** The version of the program already in place, or null to (re)install it. */
async function installedVersion(
  program: string,
  user: boolean,
  deps: MarketplaceDeps,
): Promise<string | null> {
  if (!fs.existsSync(program)) return null
  // Don't keep a system-wide program that others can change, and don't run one
  // as root.
  const asAdmin = process.getuid?.() === deps.adminUid
  if (deps.platform !== "win32" && (!user || asAdmin)) {
    if (!adminOnly(program, deps)) return null
  }
  try {
    const { stdout } = await promisify(execFile)(program, ["version"], {
      timeout: 10_000,
      windowsHide: true,
    })
    return stdout.match(/\d+\.\d+(\.\d+)?/)?.[0] ?? null
  } catch {
    return null
  }
}

function hasServer(settings: string, server: string): boolean {
  try {
    // PowerShell's "-Encoding UTF8" writes a byte-order mark.
    const text = fs.readFileSync(settings, "utf8").replace(/^\uFEFF/, "")
    return JSON.parse(text).server === server
  } catch {
    return false
  }
}

function makeInstallDir(dir: string, user: boolean, deps: MarketplaceDeps) {
  fs.mkdirSync(dir, { recursive: true, mode: user ? 0o700 : 0o755 })
  if (user || deps.platform === "win32") return // Program Files sets its own
  if (fs.lstatSync(dir).isSymbolicLink()) {
    throw new Error(`${dir} is a link; remove it and try again`)
  }
  fs.chownSync(dir, process.getuid!(), process.getgid!())
  fs.chmodSync(dir, 0o755)
}

const notPermitted = (dir: string) =>
  Object.assign(new Error(`Not permitted to write to ${dir}`), {
    code: "EACCES",
  })

function claudeSettings(server: string, program: string): string {
  const marketplace = `${server}/api/claude-marketplace/marketplace.json`
  // Willow's default name for this marketplace.
  const name = `${new URL(server).hostname.split(".")[0]}-personal`

  return `
Claude Desktop managed settings:

${JSON.stringify(
  {
    allowedPluginMarketplaces: [desktopEntry(server, program)],
  },
  null,
  2,
)}

Claude Code: each user runs this once, without sudo. It signs in and adds the
marketplace; add --plugin <name> to install a plugin too.

  ${npxCommand("add", server)}

Or set it up by hand. These settings use npx, not the installed program:

${settingsSnippet(server, name)}

"${name}" has to match the "name" in your marketplace.json.

Before Claude Code uses them, sign in once, without sudo. The first npx download
can take longer than Claude Code waits:

  ${npxCommand("login", server)}

That sign-in also works for Claude Desktop on this computer.`
}

async function install(
  server: string,
  user: boolean,
  program: string,
  settings: string,
  deps: MarketplaceDeps,
) {
  const key = artifactKey(deps.platform, deps.arch)
  const { version, artifacts } = await fetchManifest(deps)
  if (!version) throw new Error("The release manifest has no version")
  const artifact = artifacts?.[key]
  if (!artifact?.url) {
    throw new Error(
      `Willow's latest release (${version}) doesn't include the sign-in program yet (${key}). Try again after the next release.`,
    )
  }

  const current = await installedVersion(program, user, deps)
  const keep = current !== null && !isOlder(current, version)
  const configure = !hasServer(settings, server)
  const dir = path.dirname(program)

  if (!keep || configure) {
    const needsRoot = !user && deps.platform !== "win32"
    if (needsRoot && process.getuid?.() !== deps.adminUid) {
      throw notPermitted(dir)
    }
    const body = keep
      ? null
      : await downloadProgram({ ...artifact, url: artifact.url }, deps)
    makeInstallDir(dir, user, deps)
    if (body) writeAtomically(program, body, 0o755)
    if (configure) {
      writeAtomically(settings, `${JSON.stringify({ server })}\n`, 0o644)
    }
  }

  deps.print(
    keep
      ? `The Willow sign-in program ${current} is already installed at ${program}; left as it is.`
      : `Installed the Willow sign-in program ${version} at ${program}`,
  )
  deps.print(`${configure ? "Wrote" : "Kept"} ${settings} (server ${server})`)
}

export async function runMarketplaceCli(
  argv: string[],
  overrides: Partial<MarketplaceDeps> = {},
): Promise<number> {
  const say = (message: string) => process.stderr.write(`${message}\n`)
  const args = parseMarketplaceArgs(argv)
  if ("error" in args) {
    say(`${args.error}\n\n${MARKETPLACE_USAGE}`)
    return 2
  }

  const deps = { ...defaultDeps(), ...overrides }
  if (args.command === "git-credential") {
    let request = ""
    if (args.operation === "get") {
      for await (const chunk of process.stdin) request += chunk
    }
    return gitCredential(args.operation, args.server, request, deps)
  }
  if (args.command === "add-signin") {
    return addSignInMarketplace(args, deps, deps.codexApps)
  }
  if (args.command === "add-git") {
    return addGitMarketplace(args, deps.print, deps.codexApps)
  }
  if (args.command === "add") {
    try {
      return await addMarketplace(args.server, args.plugin, deps)
    } catch (error) {
      say((error as Error).message)
      return 1
    }
  }
  if (
    args.command !== "install" &&
    args.command !== "uninstall" &&
    args.command !== "add-desktop"
  ) {
    if (args.command === "logout") await removeGitSignIn(args.server)
    return runSignIn(args.command, args.server, deps)
  }
  // Under sudo, "your own" folder would be root's.
  if (args.command === "add-desktop" && args.user && process.getuid?.() === 0) {
    say("--user needs no admin rights: run this again without sudo.")
    return 1
  }
  const dir = args.user ? deps.userDir : deps.systemDir
  const suffix = deps.platform === "win32" ? ".exe" : ""
  const program = path.join(dir, `${PROGRAM}${suffix}`)
  const settings = path.join(dir, SETTINGS_FILE)
  try {
    if (args.command === "install") {
      await install(args.server, args.user, program, settings, deps)
      deps.print(claudeSettings(args.server, program))
    } else if (args.command === "add-desktop") {
      await install(args.server, args.user, program, settings, deps)
      return await addToDesktop(args.server, program, deps, args.available)
    } else {
      const found = [program, settings].filter((file) => fs.existsSync(file))
      for (const file of found) fs.rmSync(file)
      deps.print(
        found.length
          ? `Removed ${found.join(" and ")}`
          : `Nothing to remove in ${dir}`,
      )
    }
    return 0
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException
    if (!["EACCES", "EPERM", "EROFS", "EBUSY"].includes(code ?? "")) {
      say(message)
      return 1
    }
    const elevate =
      deps.platform === "win32"
        ? "from an administrator terminal (and close Claude if it's running)"
        : "with sudo"
    say(
      args.user
        ? `Not permitted to change ${dir}: ${message}`
        : `Not permitted to change ${dir}. Run this again ${elevate}, or add --user to install for yourself only.`,
    )
    return 1
  }
}
