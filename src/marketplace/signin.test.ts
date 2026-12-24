import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, test, vi } from "vitest"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { runMarketplaceCli, type MarketplaceDeps } from "./cli.ts"
import { windowsOpenCommand } from "./signin.ts"

const bin = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "cli.ts",
)

let server: http.Server
let base: string
let home: string
let tokenStatus: number
let userinfoStatus: number
let challenge: string
let clientName: string
let grants: string[]
let logins: number
let opened: string[]
let output: string
let errors: string

/** Stands in for the person approving in the browser. */
function approve(url: string) {
  const params = new URL(url).searchParams
  challenge = params.get("code_challenge")!
  const back = new URL(params.get("redirect_uri")!)
  back.searchParams.set("code", "the-code")
  back.searchParams.set("state", params.get("state")!)
  void fetch(back)
}

const deps: Partial<MarketplaceDeps> = {
  print: (text) => {
    output += `${text}\n`
  },
  async openBrowser(url) {
    opened.push(url)
    approve(url)
  },
  startLoginProcess: () => {
    logins++
  },
}

const stateFile = (extension: string) =>
  path.join(
    home,
    "claude-marketplace",
    `${new URL(base).host.replace(":", "_")}.${extension}`,
  )

const readSession = () => JSON.parse(fs.readFileSync(stateFile("json"), "utf8"))

function writeState(extension: string, content: string) {
  fs.mkdirSync(path.dirname(stateFile(extension)), { recursive: true })
  fs.writeFileSync(stateFile(extension), content)
}

const saveSession = (overrides: object = {}) =>
  writeState(
    "json",
    JSON.stringify({
      clientId: "client-1",
      accessToken: "saved-access",
      refreshToken: "saved-refresh",
      expiresAt: Date.now() + 3600_000,
      ...overrides,
    }),
  )

/** Runs a command in this process and collects what Claude would read. */
function run(command: string, overrides: Partial<MarketplaceDeps> = {}) {
  output = ""
  errors = ""
  return runMarketplaceCli([command, "--base-url", base], {
    ...deps,
    ...overrides,
  })
}

const headers = (token: string) =>
  `${JSON.stringify({ Authorization: `Bearer ${token}` })}\n`

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "willow-marketplace-"))
  process.env.WILLOW_HOME = home
  tokenStatus = 200
  userinfoStatus = 200
  challenge = ""
  clientName = ""
  grants = []
  logins = 0
  opened = []
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    errors += text
    return true
  })
  server = http.createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    const reply = (status: number, json: object) =>
      res.writeHead(status).end(JSON.stringify(json))

    if (req.url === "/userinfo") return reply(userinfoStatus, {})
    if (req.url === "/register") {
      clientName = JSON.parse(body).client_name
      return reply(201, { client_id: "client-1" })
    }
    if (req.url === "/token") {
      const params = new URLSearchParams(body)
      grants.push(params.get("grant_type")!)
      if (params.get("grant_type") === "authorization_code") {
        const digest = crypto
          .createHash("sha256")
          .update(params.get("code_verifier")!)
          .digest("base64url")
        if (digest !== challenge) return reply(400, { error: "invalid_grant" })
        // The sign-in only ever asks for a marketplace-only token.
        if (params.get("resource") !== "urn:willow:plugin-marketplace") {
          return reply(400, { error: "invalid_target" })
        }
      }
      return reply(tokenStatus, {
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_in: 3600,
      })
    }
    reply(404, {})
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

afterEach(() => {
  vi.restoreAllMocks()
  server.close()
  server.closeAllConnections()
  delete process.env.WILLOW_HOME
  fs.rmSync(home, { recursive: true, force: true })
})

test("token prints the headers for a saved sign-in", async () => {
  saveSession()
  assert.equal(await run("token"), 0)
  assert.equal(output, headers("saved-access"))
  assert.deepEqual(grants, [])
  assert.equal(logins, 0)
})

test("token renews an expired or revoked access token", async () => {
  saveSession({ expiresAt: Date.now() - 1 })
  assert.equal(await run("token"), 0)
  assert.equal(output, headers("new-access"))
  assert.equal(readSession().refreshToken, "new-refresh")

  saveSession()
  userinfoStatus = 401
  assert.equal(await run("token"), 0)
  assert.equal(output, headers("new-access"))
  assert.deepEqual(grants, ["refresh_token", "refresh_token"])
})

test("token starts one sign-in and doesn't wait when signed out", async () => {
  assert.equal(await run("token"), 1)
  assert.match(errors, /marketplace login --base-url http/)
  assert.equal(await run("token"), 1)
  assert.equal(output, "")
  assert.equal(logins, 1)

  const hoursAgo = (hours: number) => {
    const at = new Date(Date.now() - hours * 60 * 60 * 1000)
    fs.utimesSync(stateFile("opened"), at, at)
  }
  hoursAgo(23)
  assert.equal(await run("token"), 1)
  assert.equal(logins, 1)
  hoursAgo(25)
  assert.equal(await run("token"), 1)
  assert.equal(logins, 2)
})

test("a rejected renewal signs out and asks again", async () => {
  saveSession({ expiresAt: 0 })
  tokenStatus = 400
  assert.equal(await run("token"), 1)
  assert.equal(fs.existsSync(stateFile("json")), false)
  assert.equal(logins, 1)
})

test("an outage or a redirect keeps the sign-in and opens nothing", async () => {
  for (const status of [500, 307]) {
    saveSession({ expiresAt: 0 })
    tokenStatus = status
    assert.equal(await run("token"), 1)
    assert.match(errors, new RegExp(`\\(${status}\\)`))
    assert.equal(fs.existsSync(stateFile("json")), true)
    assert.equal(logins, 0)
  }
})

test("login saves what the sign-in program reads, privately", async () => {
  assert.equal(await run("login"), 0, errors)
  assert.deepEqual(grants, ["authorization_code"])
  assert.equal(clientName, "Willow plugin marketplace")
  assert.ok(opened[0]!.startsWith(`${base}/authorize?`))

  const session = readSession()
  assert.deepEqual(Object.keys(session), [
    "clientId",
    "accessToken",
    "refreshToken",
    "expiresAt",
  ])
  assert.ok(Number.isInteger(session.expiresAt))
  assert.ok(session.expiresAt > Date.now() + 3500_000)
  assert.deepEqual(fs.readdirSync(path.dirname(stateFile("json"))), [
    path.basename(stateFile("json")),
  ])
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(stateFile("json")).mode & 0o777, 0o600)
    assert.equal(
      fs.statSync(path.dirname(stateFile("json"))).mode & 0o777,
      0o700,
    )
  }

  assert.equal(await run("token"), 0)
  assert.equal(output, headers("new-access"))
  assert.equal(await run("logout"), 0)
  assert.equal(fs.existsSync(stateFile("json")), false)
})

test("login joins a sign-in that is already waiting", async () => {
  let waitingAt: (url: string) => void
  const pending = new Promise<string>((resolve) => (waitingAt = resolve))
  const first = run("login", { openBrowser: async (url) => waitingAt(url) })
  const url = await pending

  assert.equal(await run("login"), 0, errors)
  assert.equal(await first, 0)
  assert.deepEqual(opened, [url])
  assert.deepEqual(grants, ["authorization_code"])
})

test("login replaces the lock of a sign-in that died", async () => {
  writeState("lock", "999999999")
  assert.equal(await run("login"), 0, errors)
  assert.equal(fs.existsSync(stateFile("lock")), false)
})

test("a lock still being written counts as a sign-in", async () => {
  writeState("lock", "")
  assert.equal(await run("token"), 1)
  assert.equal(logins, 0)
})

test("login opens nothing but the portal's sign-in page", async () => {
  writeState("lock", String(process.pid))
  writeState("url", "file:///etc/passwd")
  const joining = run("login")
  setTimeout(() => fs.rmSync(stateFile("lock")), 100)
  assert.equal(await joining, 1)
  assert.match(errors, /didn't finish/)
  assert.deepEqual(opened, [])
})

test("Windows opens the whole address, without a shell", () => {
  const url = "https://acme.example/authorize?a=1&b=%20'"
  const [command, args] = windowsOpenCommand(url, { SystemRoot: "D:\\Win" })
  assert.equal(
    command,
    "D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  )
  assert.equal(
    args.at(-1),
    "Start-Process 'https://acme.example/authorize?a=1&b=%20'''",
  )
})

test("the willow-plugins binary prints the headers and exits", async () => {
  saveSession()
  const started = Date.now()
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [bin, "marketplace", "token", "--base-url", base],
    { env: { ...process.env, WILLOW_HOME: home } },
  )
  assert.equal(stdout, headers("saved-access"))
  assert.ok(Date.now() - started < 10_000)
})
