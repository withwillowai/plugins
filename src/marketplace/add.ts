/**
 * `willow-plugins marketplace add`: signs in, adds the marketplace to Claude Code's user
 * settings, and has the `claude` CLI register it and install a plugin.
 */
import { execFile } from "child_process"
import crypto from "crypto"
import fs from "fs"
import os from "os"
import path from "path"
import { isDeepStrictEqual } from "util"
import { npxCommand, signedInToken, type SignInDeps } from "./signin.ts"

const CATALOG_TIMEOUT_MS = 60 * 1000
// Each run may download the marketplace and its plugins.
const PROGRAM_TIMEOUT_MS = 3 * 60 * 1000

/** Plugin and marketplace names. They end up as arguments to other programs. */
export const isName = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)

const marketplaceUrl = (server: string) =>
  `${server}/api/claude-marketplace/marketplace.json`

/** The `extraKnownMarketplaces` entry for Claude Code. */
export const claudeCodeEntry = (server: string) => ({
  source: {
    source: "url",
    url: `${marketplaceUrl(server)}?client=claude-code`,
    headersHelper: npxCommand("token", server),
  },
  autoUpdate: true,
})

export const settingsSnippet = (server: string, name: string) =>
  JSON.stringify(
    { extraKnownMarketplaces: { [name]: claudeCodeEntry(server) } },
    null,
    2,
  )

export function writeAtomically(
  file: string,
  data: string | Buffer,
  mode: number,
) {
  const temp = `${file}.${crypto.randomBytes(6).toString("hex")}.tmp`
  try {
    fs.writeFileSync(temp, data, { mode, flag: "wx" })
    fs.chmodSync(temp, mode) // the umask may have narrowed it
    fs.renameSync(temp, file)
  } finally {
    fs.rmSync(temp, { force: true })
  }
}

export const claudeSettingsFile = (
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
) =>
  path.join(
    path.resolve(env.CLAUDE_CONFIG_DIR || path.join(home, ".claude")),
    "settings.json",
  )

/** Where a file really is, so writing it doesn't replace a link to it. */
function linkTarget(file: string): string {
  try {
    return fs.realpathSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }
  // Nothing there: either no file yet, or a link to a file that isn't there.
  try {
    return path.resolve(path.dirname(file), fs.readlinkSync(file))
  } catch {
    return file
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** Where a settings entry points, safe to print: no query or credentials. */
function addressOf(entry: unknown): string {
  const source = isObject(entry) && isObject(entry.source) ? entry.source : {}
  if (source.source === "url" && typeof source.url === "string") {
    try {
      const { origin, pathname } = new URL(source.url)
      return `${origin}${pathname}`
    } catch {
      return "an address that isn't a URL"
    }
  }
  return "a different kind of source"
}

export type SettingsChange =
  | { status: "written" | "unchanged" }
  | { status: "invalid"; reason: string }
  | { status: "conflict"; address: string }

/** Merges the marketplace into a settings file, keeping everything else. */
export function addToSettings(
  file: string,
  name: string,
  server: string,
): SettingsChange {
  const target = linkTarget(file)
  let text: string | null = null
  let mode = 0o600
  try {
    text = fs.readFileSync(target, "utf8")
    mode = fs.statSync(target).mode & 0o7777
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
  }

  let settings: unknown = {}
  if (text !== null) {
    try {
      settings = JSON.parse(text.replace(/^\uFEFF/, ""))
    } catch {
      return { status: "invalid", reason: "isn't valid JSON" }
    }
  }
  if (!isObject(settings)) {
    return { status: "invalid", reason: "isn't a JSON object" }
  }
  const known = settings.extraKnownMarketplaces ?? {}
  if (!isObject(known)) {
    return {
      status: "invalid",
      reason: `has an "extraKnownMarketplaces" that isn't an object`,
    }
  }

  const existing = Object.prototype.hasOwnProperty.call(known, name)
    ? known[name]
    : undefined
  if (existing !== undefined) {
    const address = addressOf(existing)
    if (address !== marketplaceUrl(server)) {
      return { status: "conflict", address }
    }
  }
  const next = { ...(existing as object), ...claudeCodeEntry(server) }
  if (isDeepStrictEqual(existing, next)) return { status: "unchanged" }

  settings.extraKnownMarketplaces = { ...known, [name]: next }
  const indent = text?.match(/\n([ \t]+)"/)?.[1] ?? 2
  let output = JSON.stringify(settings, null, indent)
  if (text === null || text.endsWith("\n")) output += "\n"
  if (text?.includes("\r\n")) output = output.replace(/\n/g, "\r\n")
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
  writeAtomically(target, output, mode)
  return { status: "written" }
}

interface Catalog {
  name: string
  plugins: { name: string; description: string }[]
}

async function fetchCatalog(server: string, token: string): Promise<Catalog> {
  let response: Response
  try {
    // The portal records a Claude app as connected for "?client=<app>", and
    // takes a fetch with no "client" for Claude Desktop. This is neither.
    response = await fetch(`${marketplaceUrl(server)}?client=setup`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "manual",
      signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    })
  } catch (error) {
    const { message, cause } = error as Error & { cause?: Error }
    throw new Error(
      `Couldn't read your marketplace: ${cause?.message || message}`,
    )
  }
  if (response.status === 401) {
    throw new Error(
      `Willow didn't accept the sign-in. Run this, then try again: ${npxCommand("logout", server)}`,
    )
  }
  if (response.status === 404) {
    throw new Error(
      `There's no plugin marketplace at ${server}. Check the address, and that your admin has turned on the Claude plugin marketplace.`,
    )
  }
  if (!response.ok) {
    throw new Error(`Couldn't read your marketplace (${response.status})`)
  }
  const body: unknown = await response.json().catch(() => null)
  if (!isObject(body) || !isName(body.name) || !Array.isArray(body.plugins)) {
    throw new Error(
      "Willow's marketplace.json is not one this command can read",
    )
  }
  return {
    name: body.name,
    plugins: body.plugins
      .filter((plugin) => isObject(plugin) && isName(plugin.name))
      .map((plugin) => ({
        name: plugin.name,
        // Printed to a terminal, so no line breaks or control characters.
        description: String(plugin.description ?? "")
          .replace(/\s+/g, " ")
          .replace(/[\x00-\x1f\x7f-\x9f]/g, "")
          .trim()
          .slice(0, 100),
      })),
  }
}

/** The program of that name on PATH, or null. */
export function findProgram(
  program: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const names =
    process.platform === "win32"
      ? [`${program}.exe`, `${program}.cmd`, `${program}.bat`]
      : [program]
  for (const entry of (env.PATH ?? env.Path ?? "").split(path.delimiter)) {
    const dir = entry.replace(/^"(.*)"$/, "$1")
    // Skip what could be any project's program: relative entries, and the
    // node_modules/.bin folders that npx puts first.
    if (!path.isAbsolute(dir)) continue
    if (/[\\/]node_modules[\\/]\.bin[\\/]?$/.test(dir)) continue
    for (const name of names) {
      const file = path.join(dir, name)
      try {
        if (!fs.statSync(file).isFile()) continue
        if (process.platform !== "win32") fs.accessSync(file, fs.constants.X_OK)
        return file
      } catch {
        // not there
      }
    }
  }
  return null
}

/** How to start a program: npm installs them on Windows as batch files. */
export function programInvocation(
  program: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(program)) {
    return { file: program, args, windowsVerbatimArguments: false }
  }
  // Node won't start a batch file itself. cmd.exe leaves quoted text alone, and
  // every argument here is a checked name or address, or a path of our own.
  const line = [program, ...args].map((part) => `"${part}"`).join(" ")
  const system = env.SystemRoot || "C:\\Windows"
  return {
    file: env.ComSpec || path.win32.join(system, "System32", "cmd.exe"),
    args: ["/d", "/s", "/c", `"${line}"`],
    windowsVerbatimArguments: true,
  }
}

/** The end of what a program printed, without colours or credentials. */
const lastLines = (output: string) =>
  output
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/Bearer\s+[^\s"']+/gi, "Bearer [hidden]")
    .replace(/\/\/[^/\s"']+@/g, "//[hidden]@")
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-3)
    .join("\n")

export function runProgram(
  program: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) {
  const invocation = programInvocation(program, args)
  type Result = { ok: boolean; output: string; stdout: string }
  return new Promise<Result>((resolve) => {
    const child = execFile(
      invocation.file,
      invocation.args,
      {
        env,
        // Not the current folder, whose project settings would apply.
        cwd: os.homedir(),
        timeout: PROGRAM_TIMEOUT_MS,
        maxBuffer: 10 * 1024 * 1024,
        windowsHide: true,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      },
      (error, stdout, stderr) =>
        resolve({
          ok: !error,
          output: lastLines(`${stdout}\n${stderr}`),
          stdout,
        }),
    )
    child.stdin?.end() // `claude -p` waits for input otherwise
  })
}

/** Registers the marketplace settings declare, then installs the plugin. */
async function setUpClaude(claude: string, name: string, plugin?: string) {
  const env = { ...process.env }
  if (env.CLAUDE_CONFIG_DIR) {
    env.CLAUDE_CONFIG_DIR = path.resolve(env.CLAUDE_CONFIG_DIR)
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "willow-claude-"))
  try {
    const noHooks = path.join(temp, "settings.json")
    fs.writeFileSync(noHooks, JSON.stringify({ disableAllHooks: true }))
    // `claude plugin` commands don't register a marketplace that's only in
    // settings; a headless run does. `/usage` answers without a model.
    // prettier-ignore
    await runProgram(claude, [
      "--setting-sources", "user",
      "--strict-mcp-config",
      "--no-session-persistence",
      "--settings", noHooks,
      "-p", "/usage",
    ], { ...env, CLAUDE_CODE_SYNC_PLUGIN_INSTALL: "1" })
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }

  // Fails unless that registered it, and picks up new plugins when it had.
  const steps = [["plugin", "marketplace", "update", name]]
  if (plugin) steps.push(["plugin", "install", `${plugin}@${name}`])
  for (const args of steps) {
    const { ok, output } = await runProgram(claude, args, env)
    if (!ok) throw new Error(`"claude ${args.join(" ")}" failed:\n${output}`)
  }
}

const pluginList = ({ plugins }: Catalog) =>
  plugins
    .map(({ name, description }) =>
      description ? `  ${name} - ${description}` : `  ${name}`,
    )
    .join("\n")

/** Root would end up owning the sign-in and the settings. */
export const underSudo = () =>
  process.getuid?.() === 0 && !!process.env.SUDO_USER

export async function addMarketplace(
  server: string,
  plugin: string | undefined,
  deps: SignInDeps,
): Promise<number> {
  const say = (message: string) => process.stderr.write(`${message}\n`)
  if (underSudo()) {
    say("Run this without sudo: it sets up Claude Code for your own user.")
    return 1
  }

  const catalog = await fetchCatalog(server, await signedInToken(server, deps))
  const { name, plugins } = catalog
  if (plugin && !plugins.some((candidate) => candidate.name === plugin)) {
    say(
      plugins.length
        ? `There's no plugin "${plugin}" in your marketplace. It has:\n${pluginList(catalog)}`
        : `There's no plugin "${plugin}" in your marketplace: it has none for you yet.`,
    )
    return 1
  }

  const file = claudeSettingsFile()
  const change = addToSettings(file, name, server)
  if (change.status === "invalid") {
    say(
      `${file} ${change.reason}, so it was left as it is. Fix it and run this again, or add this to it yourself:\n\n${settingsSnippet(server, name)}`,
    )
    return 1
  }
  if (change.status === "conflict") {
    say(
      `${file} already has a marketplace named "${name}" that points at ${change.address}, so it was left as it is. Remove that entry and run this again.`,
    )
    return 1
  }
  deps.print(
    change.status === "written"
      ? `Added the marketplace "${name}" to ${file}`
      : `The marketplace "${name}" is already in ${file}`,
  )

  const claude = findProgram("claude")
  let ready = false
  if (!claude) {
    say("The claude command isn't on your PATH.")
  } else {
    say("Setting up Claude Code. This can take a minute...")
    try {
      await setUpClaude(claude, name, plugin)
      ready = true
    } catch (error) {
      say((error as Error).message)
    }
  }

  const target = `${plugin ?? "<plugin>"}@${name}`
  if (ready && plugin) {
    deps.print(
      `Installed ${target}. To use it, restart Claude Code or run /reload-plugins in it.`,
    )
    return 0
  }
  if (!plugin) {
    deps.print(
      plugins.length
        ? `Plugins in "${name}":\n${pluginList(catalog)}`
        : `"${name}" has no plugins for you yet.`,
    )
  }
  if (ready) {
    deps.print(
      `To install one, run:\n  claude plugin install ${target}\nor inside Claude Code:\n  /plugin install ${target}`,
    )
  } else {
    // Claude Code registers what settings declare when it starts.
    deps.print(
      `To finish, start Claude Code (restart it if it's open) and run:\n  /plugin install ${target}`,
    )
  }
  return plugin ? 1 : 0
}
