/**
 * Sign-in for a Willow plugin marketplace.
 *
 * Claude Code runs `willow-plugins marketplace token` as the marketplace's headersHelper:
 * through a shell, without a terminal, and it gives up after 10 seconds. So
 * `token` never waits for the user; a missing sign-in is finished by a separate
 * `login` process.
 *
 * The files in <willow home>/claude-marketplace are shared with the sign-in
 * program that Claude Desktop runs (marketplacehelper in the device scanner):
 * one sign-in works for both. Keep names, fields and the lock rules in step.
 *
 * This is its own OAuth sign-in against the Willow portal, separate from the
 * one the `willow` CLI keeps.
 */
import { spawn } from "child_process"
import crypto from "crypto"
import fs from "fs"
import http from "http"
import type { AddressInfo } from "net"
import os from "os"
import path from "path"

export type SignInCommand = "token" | "login" | "logout"

export interface SignInDeps {
  /** Writes a line to stdout, which Claude reads. */
  print: (text: string) => void
  openBrowser: (url: string) => Promise<void>
  /** Starts `login` in a process that outlives this one. */
  startLoginProcess: (server: string, logFile: string) => void
}

// Together these keep `token` well inside Claude Code's 10 seconds.
const USERINFO_TIMEOUT_MS = 1500
const RENEW_TIMEOUT_MS = 4500
const RENEW_WAIT_MS = 1000
// `register` and the code exchange happen while the user is waiting anyway.
const SIGN_IN_REQUEST_TIMEOUT_MS = 20 * 1000
const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000
// Claude checks every few minutes; an ignored sign-in tab comes back once a day.
const REOPEN_AFTER_MS = 24 * 60 * 60 * 1000
// Asks Willow for a token that only downloads plugins. It has no session limit,
// so one sign-in keeps the plugins updating.
const MARKETPLACE_RESOURCE = "urn:willow:plugin-marketplace"

interface Session {
  clientId: string
  accessToken: string
  refreshToken?: string
  /** Milliseconds since the epoch. */
  expiresAt: number
}

interface TokenResponse {
  access_token?: string
  refresh_token?: string
  expires_in?: number
  error?: string
}

const say = (message: string) => process.stderr.write(`${message}\n`)
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * A command people can paste, or that Claude Code can run. `@latest`, so a fix
 * reaches everyone without anyone editing their settings.
 */
export const npxCommand = (command: SignInCommand | "add", server: string) =>
  `npx -y @willowai/plugins@latest marketplace ${command} --base-url ${server}`

export const willowHome = () =>
  process.env.WILLOW_HOME || path.join(os.homedir(), ".willow")

function filesFor(server: string) {
  const home = willowHome()
  const dir = path.join(home, "claude-marketplace")
  const base = path.join(dir, new URL(server).host.replace(/[^a-z0-9.-]/g, "_"))
  return {
    dir,
    session: `${base}.json`,
    lock: `${base}.lock`,
    url: `${base}.url`,
    opened: `${base}.opened`,
    log: `${base}.log`,
  }
}

type Files = ReturnType<typeof filesFor>

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8")
  } catch {
    return null
  }
}

function ageMs(file: string): number | null {
  try {
    return Date.now() - fs.statSync(file).mtimeMs
  } catch {
    return null
  }
}

const remove = (file: string) => fs.rmSync(file, { force: true })

const makeDir = (files: Files) =>
  fs.mkdirSync(files.dir, { recursive: true, mode: 0o700 })

/** Replaces a file atomically with one only this user can read. */
async function writePrivate(files: Files, file: string, data: string) {
  makeDir(files)
  const temp = path.join(
    files.dir,
    `.tmp-${crypto.randomBytes(6).toString("hex")}`,
  )
  try {
    fs.writeFileSync(temp, data, { mode: 0o600, flag: "wx" })
    // Windows refuses to replace a file another process has open for a moment.
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(temp, file)
        return
      } catch (error) {
        if (attempt === 5) throw error
        await sleep(50)
      }
    }
  } finally {
    remove(temp)
  }
}

function readSession(files: Files): Session | null {
  try {
    return JSON.parse(readText(files.session) ?? "null")
  } catch {
    return null
  }
}

/** Redirects aren't followed, so a token is never re-sent somewhere else. */
const request = (url: string, timeoutMs: number, init: RequestInit = {}) =>
  fetch(url, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  })

async function requestToken(
  server: string,
  params: Record<string, string>,
  timeoutMs: number,
): Promise<{ status: number; body: TokenResponse }> {
  const response = await request(`${server}/token`, timeoutMs, {
    method: "POST",
    body: new URLSearchParams(params),
  })
  const body = (await response.json().catch(() => ({}))) as TokenResponse
  return { status: response.status, body }
}

function toSession(
  clientId: string,
  token: TokenResponse,
  previousRefresh?: string,
): Session {
  const expiresIn = token.expires_in! > 0 ? token.expires_in! : 3600
  return {
    clientId,
    accessToken: token.access_token!,
    refreshToken: token.refresh_token || previousRefresh,
    expiresAt: Math.floor(Date.now() + expiresIn * 1000),
  }
}

const saveSession = (files: Files, session: Session) =>
  writePrivate(files, files.session, JSON.stringify(session))

/** False only when Willow says the token is no longer valid. */
async function accepted(server: string, token: string): Promise<boolean> {
  try {
    const response = await request(`${server}/userinfo`, USERINFO_TIMEOUT_MS, {
      headers: { Authorization: `Bearer ${token}` },
    })
    await response.body?.cancel() // an unread body would keep us running
    return response.status !== 401
  } catch {
    return true
  }
}

/**
 * A working access token without involving the user, or null when they have to
 * sign in. Throws when Willow can't be asked, which keeps the sign-in.
 */
async function silentToken(
  server: string,
  files: Files,
): Promise<string | null> {
  const saved = readSession(files)
  if (!saved) return null
  if (
    saved.accessToken &&
    saved.expiresAt > Date.now() + 60_000 &&
    (await accepted(server, saved.accessToken))
  ) {
    return saved.accessToken
  }
  if (!saved.refreshToken) return null

  const { status, body } = await requestToken(
    server,
    {
      grant_type: "refresh_token",
      refresh_token: saved.refreshToken,
      client_id: saved.clientId,
    },
    RENEW_TIMEOUT_MS,
  ).catch((error: Error) => {
    throw new Error(`Could not reach Willow: ${error.message}`)
  })
  if (status === 200 && body.access_token) {
    await saveSession(
      files,
      toSession(saved.clientId, body, saved.refreshToken),
    )
    return body.access_token
  }
  if (status !== 400 && status !== 401) {
    throw new Error(`Willow could not renew the sign-in (${status})`)
  }
  // Another run may have renewed it while this one was waiting.
  const renewed = () => {
    const now = readSession(files)
    return now && now.refreshToken !== saved.refreshToken ? now : null
  }
  let current = renewed()
  if (!current) {
    await sleep(RENEW_WAIT_MS)
    current = renewed()
  }
  if (current) return current.accessToken
  remove(files.session)
  return null
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0) // only checks that the process is there
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** Whether a `login` process is waiting for the user right now. */
function signInPending(files: Files): boolean {
  const age = ageMs(files.lock)
  if (age === null) return false
  if (age < SIGN_IN_TIMEOUT_MS) {
    const owner = readText(files.lock) ?? ""
    const pid = Number(owner.trim())
    if (Number.isInteger(pid) && pid > 0 && isAlive(pid)) return true
    // Just created, and its owner hasn't written the pid yet.
    if (owner === "" && age < 5000) return true
  }
  remove(files.lock)
  return false
}

async function startSignIn(server: string, files: Files, deps: SignInDeps) {
  if (signInPending(files)) return
  const sinceOpened = ageMs(files.opened)
  if (sinceOpened !== null && sinceOpened < REOPEN_AFTER_MS) return
  await writePrivate(files, files.opened, "")
  try {
    deps.startLoginProcess(server, files.log)
  } catch (error) {
    remove(files.opened)
    throw error
  }
}

/** Opens the address only if it is this portal's sign-in page. */
async function openSignInPage(server: string, url: string, deps: SignInDeps) {
  if (url.startsWith(`${server}/authorize?`)) await deps.openBrowser(url)
}

/** Waits for the sign-in another process is running, reopening its page. */
async function joinSignIn(server: string, files: Files, deps: SignInDeps) {
  const previous = readSession(files)?.accessToken
  const url = readText(files.url)
  if (url) {
    say(`A sign-in is already waiting. If no browser opened, visit:\n  ${url}`)
    await openSignInPage(server, url, deps)
  }
  const deadline = Date.now() + SIGN_IN_TIMEOUT_MS
  while (Date.now() < deadline) {
    const pending = signInPending(files)
    const session = readSession(files)
    if (session && session.accessToken !== previous) return
    if (!pending) {
      throw new Error("The sign-in didn't finish; run login again")
    }
    await sleep(250)
  }
  throw new Error("Sign-in timed out")
}

async function register(server: string, redirectUri: string): Promise<string> {
  const response = await request(
    `${server}/register`,
    SIGN_IN_REQUEST_TIMEOUT_MS,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Willow plugin marketplace",
        redirect_uris: [redirectUri],
      }),
    },
  )
  const body = (await response.json().catch(() => ({}))) as {
    client_id?: string
  }
  if (!response.ok || !body.client_id) {
    throw new Error(`Willow refused the sign-in (${response.status})`)
  }
  return body.client_id
}

/** Opens the browser and waits for Willow to send it back to this computer. */
async function signIn(server: string, files: Files, deps: SignInDeps) {
  makeDir(files)
  try {
    fs.writeFileSync(files.lock, String(process.pid), {
      flag: "wx",
      mode: 0o600,
    })
  } catch {
    throw new Error("A sign-in is already starting")
  }

  const state = crypto.randomBytes(16).toString("base64url")
  const verifier = crypto.randomBytes(32).toString("base64url")
  let clientId = ""
  let redirectUri = ""
  let finish: (error?: Error) => void = () => {}
  const finished = new Promise<void>((resolve, reject) => {
    finish = (error) => (error ? reject(error) : resolve())
  })

  const redeem = async (code: string) => {
    if (!code) throw new Error("Sign-in was not approved")
    const { status, body } = await requestToken(
      server,
      {
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
        client_id: clientId,
        resource: MARKETPLACE_RESOURCE,
      },
      SIGN_IN_REQUEST_TIMEOUT_MS,
    )
    if (status !== 200 || !body.access_token) {
      // An OAuth error code is safe to print; other server text may not be.
      const reason = /^[a-z_]{1,64}$/.test(body.error ?? "") ? body.error : ""
      throw new Error(`Sign-in failed (${status} ${reason})`)
    }
    await saveSession(files, toSession(clientId, body))
  }

  const listener = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", redirectUri)
    if (
      url.pathname !== "/callback" ||
      url.searchParams.get("state") !== state
    ) {
      res.writeHead(404).end()
      return
    }
    let failure: Error | undefined
    try {
      await redeem(url.searchParams.get("code") ?? "")
    } catch (error) {
      failure = error as Error
    }
    res.writeHead(failure ? 400 : 200, {
      "Content-Type": "text/plain; charset=utf-8",
      Connection: "close",
    })
    res.end(
      failure
        ? "Willow sign-in failed. Please try again."
        : "Signed in to Willow. Your plugins will appear in Claude shortly. You can close this tab.",
      () => finish(failure),
    )
  })

  let timeout: NodeJS.Timeout | undefined
  try {
    await new Promise<void>((resolve) =>
      listener.listen(0, "127.0.0.1", resolve),
    )
    const { port } = listener.address() as AddressInfo
    redirectUri = `http://127.0.0.1:${port}/callback`
    try {
      clientId = await register(server, redirectUri)
    } catch (error) {
      // Nothing was shown to the user, so the next check may try again.
      remove(files.opened)
      throw error
    }

    const authorize = `${server}/authorize?${new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      state,
      code_challenge: crypto
        .createHash("sha256")
        .update(verifier)
        .digest("base64url"),
      code_challenge_method: "S256",
    })}`
    await writePrivate(files, files.url, authorize)
    say(`Sign in to Willow to continue:\n  ${authorize}`)
    await openSignInPage(server, authorize, deps)

    timeout = setTimeout(
      () => finish(new Error("Sign-in timed out")),
      SIGN_IN_TIMEOUT_MS,
    )
    await finished
  } finally {
    clearTimeout(timeout)
    listener.close()
    listener.closeAllConnections()
    remove(files.lock)
    remove(files.url)
  }
}

async function login(server: string, files: Files, deps: SignInDeps) {
  // If Willow can't be asked, signing in again will say what's wrong.
  if (await silentToken(server, files).catch(() => null)) {
    remove(files.opened)
    say("Already signed in.")
    return
  }
  if (signInPending(files)) await joinSignIn(server, files, deps)
  else await signIn(server, files, deps)
  remove(files.opened)
  say("Signed in to Willow.")
}

/** A token, signing in first (and waiting for the browser) if needed. */
export async function signedInToken(
  server: string,
  deps: SignInDeps,
): Promise<string> {
  const files = filesFor(server)
  await login(server, files, deps)
  const token = await silentToken(server, files)
  if (!token) {
    throw new Error(
      `The sign-in didn't work. Run this, then try again: ${npxCommand("logout", server)}`,
    )
  }
  return token
}

export async function runSignIn(
  command: SignInCommand,
  server: string,
  deps: SignInDeps,
): Promise<number> {
  const files = filesFor(server)
  try {
    if (command === "logout") {
      for (const file of [files.session, files.lock, files.url, files.opened]) {
        remove(file)
      }
      say("Signed out of the Willow marketplace.")
    } else if (command === "login") {
      await login(server, files, deps)
    } else {
      const token = await silentToken(server, files)
      if (!token) {
        await startSignIn(server, files, deps)
        say(
          `Not signed in to Willow. Finish signing in in your browser, or run: ${npxCommand("login", server)}`,
        )
        return 1
      }
      deps.print(JSON.stringify({ Authorization: `Bearer ${token}` }))
    }
    return 0
  } catch (error) {
    say((error as Error).message)
    return 1
  }
}

/**
 * git's credential helper for the Willow marketplace repository: the password
 * is the sign-in's token. Like `token`, it never waits for the user.
 */
export async function gitCredential(
  operation: string,
  server: string,
  request: string,
  deps: SignInDeps,
): Promise<number> {
  // git also offers to store or erase what it was given.
  if (operation !== "get") return 0
  const asked = new Map(
    request.split(/\r?\n/).map((line) => {
      const eq = line.indexOf("=")
      return [line.slice(0, eq), line.slice(eq + 1)]
    }),
  )
  const { protocol, host } = new URL(server)
  if (`${asked.get("protocol")}:` !== protocol || asked.get("host") !== host) {
    return 0
  }
  try {
    const files = filesFor(server)
    const token = await silentToken(server, files)
    if (token) {
      deps.print(`username=willow\npassword=${token}`)
      return 0
    }
    await startSignIn(server, files, deps)
    say(
      `Not signed in to Willow. Finish signing in in your browser, or run: ${npxCommand("login", server)}`,
    )
  } catch (error) {
    say((error as Error).message)
  }
  // Stops git from asking for a password of its own.
  deps.print("quit=1")
  return 0
}

/**
 * Windows PowerShell opens the address: no shell parses it, so its `&` stay,
 * and `windowsHide` keeps a console window from flashing up.
 */
export function windowsOpenCommand(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): [string, string[]] {
  const powershell = path.win32.join(
    env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  )
  const start = `Start-Process '${url.replace(/'/g, "''")}'`
  return [powershell, ["-NoProfile", "-NonInteractive", "-Command", start]]
}

export async function openBrowser(url: string) {
  try {
    if (process.platform === "win32") {
      // `open` doesn't hide PowerShell's window when we have no console.
      const child = spawn(...windowsOpenCommand(url), {
        stdio: "ignore",
        windowsHide: true,
      })
      await new Promise((resolve, reject) => {
        child.once("spawn", resolve)
        child.once("error", reject)
      })
    } else {
      // This package has no runtime dependencies.
      const opener = process.platform === "darwin" ? "open" : "xdg-open"
      const child = spawn(opener, [url], { stdio: "ignore", detached: true })
      await new Promise((resolve, reject) => {
        child.once("spawn", resolve)
        child.once("error", reject)
      })
      child.unref()
    }
  } catch {
    say("Couldn't open a browser; open the link above yourself.")
  }
}

export function startLoginProcess(server: string, logFile: string) {
  const log = fs.openSync(logFile, "w", 0o600)
  // Claude waits for this process's output pipes to close, so the child writes
  // to the log instead of inheriting them.
  const child = spawn(
    process.execPath,
    [
      ...process.execArgv,
      process.argv[1]!,
      "marketplace",
      "login",
      "--base-url",
      server,
    ],
    { detached: true, stdio: ["ignore", log, log], windowsHide: true },
  )
  child.on("error", () => {})
  child.unref()
  fs.closeSync(log)
}
