/**
 * `willow-plugins marketplace add --repo`: adds a marketplace kept in git to
 * Claude Code, Codex or GitHub Copilot CLI and installs a plugin from it, all
 * through that tool's own commands and the user's own git access.
 */
import fs from "fs"
import os from "os"
import path from "path"
import { findProgram, isName, runProgram, underSudo } from "./add.ts"
import { addGitSignIn } from "./git-signin.ts"
import { npxCommand, signedInToken, type SignInDeps } from "./signin.ts"

const TOOLS = {
  "claude-code": {
    label: "Claude Code",
    program: "claude",
    install: "install",
    update: "update",
    after: "Restart Claude Code, or run /reload-plugins in it, to use it.",
  },
  codex: {
    label: "Codex",
    program: "codex",
    install: "add",
    update: "upgrade",
    after: "Restart Codex (or quit and reopen the ChatGPT app) to use it.",
  },
  "github-copilot": {
    label: "GitHub Copilot CLI",
    program: "copilot",
    install: "install",
    update: "update",
    after: "Restart Copilot to use it.",
  },
}

export type GitClient = keyof typeof TOOLS

export const GIT_CLIENTS: string[] = Object.keys(TOOLS)

/**
 * The `codex` inside the ChatGPT desktop app, for people who never installed
 * the command line. It shares `~/.codex` with it.
 */
export const appCodexPaths = (
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string[] =>
  platform === "darwin"
    ? ["/Applications", path.posix.join(home, "Applications")].map((dir) =>
        // macOS paths, whichever system builds them.
        path.posix.join(
          dir,
          "ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
        ),
      )
    : []

/** `owner/repo` on GitHub, or an https git URL with nothing to escape. */
export const isRepo = (value: string) =>
  /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/.test(value) ||
  /^https:\/\/[A-Za-z0-9][A-Za-z0-9.-]*(\/[A-Za-z0-9_][\w.~-]*)+$/.test(value)

/**
 * One spelling of a repository's address, so the same repository is recognized
 * however a tool reports it. Null for what isn't a git repository's address.
 */
export function repoKey(source: string): string | null {
  let address = source.trim()
  const ssh = address.match(/^[\w.-]+@([\w.-]+):(.+)$/)
  if (ssh) address = `https://${ssh[1]}/${ssh[2]}`
  else if (/^[\w-][\w.-]*\/[\w.-]+([@#].*)?$/.test(address)) {
    address = `https://github.com/${address.replace(/[@#].*$/, "")}`
  }
  let url: URL
  try {
    url = new URL(address)
  } catch {
    return null
  }
  if (!["https:", "http:", "ssh:", "git:"].includes(url.protocol)) return null
  const path = url.pathname.replace(/\/+$/, "").replace(/\.git$/i, "")
  return `${url.hostname}${path}`.toLowerCase()
}

interface Known {
  name: string
  repo: string | null
}

/** Reads `plugin marketplace list --json`, which each tool shapes its own way. */
export function readMarketplaces(json: string): Known[] {
  const data = JSON.parse(json)
  const entries = Array.isArray(data) ? data : data?.marketplaces
  if (!Array.isArray(entries)) throw new Error("not a list of marketplaces")
  return entries.flatMap((entry) => {
    if (!isName(entry?.name)) return []
    // Codex nests the address, Claude Code has "repo" or "url", and Copilot
    // writes "GitHub: owner/repo".
    const source =
      entry.marketplaceSource?.source ??
      entry.repo ??
      entry.url ??
      (typeof entry.source === "string"
        ? entry.source.replace(/^[A-Za-z]+: /, "")
        : undefined)
    return [
      {
        name: entry.name,
        repo: typeof source === "string" ? repoKey(source) : null,
      },
    ]
  })
}

/** The tools whose Willow marketplace is a repository with the Willow sign-in. */
export type SignInGitClient = Exclude<GitClient, "claude-code">

async function checkMarketplace(server: string, repo: string, token: string) {
  const basic = Buffer.from(`willow:${token}`).toString("base64")
  const response = await fetch(`${repo}/info/refs?service=git-upload-pack`, {
    headers: { Authorization: `Basic ${basic}` },
    redirect: "manual",
    signal: AbortSignal.timeout(2 * 60 * 1000),
  }).catch((error: Error & { cause?: Error }) => {
    throw new Error(
      `Couldn't read your marketplace: ${error.cause?.message || error.message}`,
    )
  })
  await response.body?.cancel() // an unread body would keep us running
  if (response.status === 401) {
    throw new Error(
      `Willow didn't accept the sign-in. Run this, then try again: ${npxCommand("logout", server)}`,
    )
  }
  if (response.status === 404) {
    throw new Error(
      `There's no plugin marketplace at ${server}. Check the address, and that your admin has turned on the plugin marketplace.`,
    )
  }
  if (!response.ok) {
    throw new Error(`Couldn't read your marketplace (${response.status})`)
  }
}

/**
 * The user's own Willow marketplace in Codex or Copilot: signs in, lets git use
 * that sign-in, then adds it like any other repository.
 */
export async function addSignInMarketplace(
  {
    server,
    client,
    plugin,
  }: { server: string; client: SignInGitClient; plugin?: string },
  deps: SignInDeps,
  codexApps: string[],
): Promise<number> {
  const say = (message: string) => process.stderr.write(`${message}\n`)
  if (underSudo()) {
    say(
      `Run this without sudo: it sets up ${TOOLS[client].label} for your own user.`,
    )
    return 1
  }
  const repo = `${server}/api/plugin-marketplace/${client}.git`
  try {
    await checkMarketplace(server, repo, await signedInToken(server, deps))
    await addGitSignIn(server)
  } catch (error) {
    say((error as Error).message)
    return 1
  }
  return addGitMarketplace({ client, repo, plugin }, deps.print, codexApps)
}

export async function addGitMarketplace(
  {
    client,
    repo,
    plugin,
    marketplace,
  }: {
    client: GitClient
    repo: string
    plugin?: string
    marketplace?: string
  },
  print: (text: string) => void,
  codexApps: string[],
): Promise<number> {
  const say = (message: string) => process.stderr.write(`${message}\n`)
  const tool = TOOLS[client]
  if (underSudo()) {
    say(`Run this without sudo: it sets up ${tool.label} for your own user.`)
    return 1
  }

  const onPath = findProgram(tool.program)
  const program =
    onPath ??
    (client === "codex" ? codexApps.find((file) => fs.existsSync(file)) : null)
  // What to type: the full path when the app's copy isn't on PATH.
  const typed =
    program && !onPath
      ? /\s/.test(program)
        ? `"${program}"`
        : program
      : tool.program
  const command = (...args: string[]) =>
    `${typed} ${["plugin", ...args].join(" ")}`
  if (!program) {
    const steps = [command("marketplace", "add", repo)]
    if (plugin) {
      steps.push(
        command(tool.install, `${plugin}@${marketplace ?? "<marketplace>"}`),
      )
    }
    say(
      `The ${tool.program} command isn't on your PATH. Install ${tool.label}, then run this again, or run these yourself:\n\n  ${steps.join("\n  ")}`,
    )
    return 1
  }

  // Fail instead of waiting for a password that can't be typed here.
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" }
  const run = async (...args: string[]) => {
    const result = await runProgram(program, ["plugin", ...args], env)
    if (!result.ok) {
      throw new Error(`"${command(...args)}" failed:\n${result.output}`)
    }
    return result.stdout
  }
  const known = async () => {
    const json = await run("marketplace", "list", "--json")
    try {
      return readMarketplaces(json)
    } catch {
      throw new Error(
        `Couldn't read "${command("marketplace", "list", "--json")}". Update ${tool.label} and try again.`,
      )
    }
  }

  const wanted = repoKey(repo)
  try {
    const before = await known()
    const namesake = before.find((entry) => entry.name === marketplace)
    // Claude Code would point the name at the new address without asking.
    if (namesake && namesake.repo !== wanted) {
      say(
        `${tool.label} already has a marketplace named "${marketplace}" from somewhere else, so nothing was changed. To replace it, run "${command("marketplace", "remove", namesake.name)}" and then this again.`,
      )
      return 1
    }
    let entry = namesake ?? before.find((item) => item.repo === wanted)
    if (entry) {
      say(`${tool.label} already has this marketplace. Refreshing it...`)
      // An old copy still installs what it has, so a failure isn't the end.
      await run("marketplace", tool.update, entry.name).catch((error) =>
        say((error as Error).message),
      )
    } else {
      say(`Adding ${repo} to ${tool.label}. This can take a minute...`)
      try {
        await run("marketplace", "add", repo)
      } catch (error) {
        throw new Error(
          `${(error as Error).message}\n\nIf it couldn't read the repository, check that you can read ${repo} with git on this computer, or ask your Willow admin for access.`,
        )
      }
      entry = (await known()).find((item) => item.repo === wanted)
      if (!entry) {
        throw new Error(
          `${tool.label} added ${repo} but doesn't list it. Update ${tool.label} and try again.`,
        )
      }
    }

    if (!plugin) {
      print(
        `${tool.label} has the marketplace "${entry.name}". To install a plugin, run:\n  ${command(tool.install, `<plugin>@${entry.name}`)}`,
      )
      return 0
    }
    const target = `${plugin}@${entry.name}`
    await run(tool.install, target)
    print(`Installed ${target} in ${tool.label}. ${tool.after}`)
    return 0
  } catch (error) {
    say((error as Error).message)
    return 1
  }
}
