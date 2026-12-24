import assert from "node:assert/strict"
import { execFile, execFileSync } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, test, vi } from "vitest"
import { runMarketplaceCli } from "./cli.ts"
import { gitCredential } from "./signin.ts"

// git runs a shell helper, and the fake tool is a shell script.
const unix = { skip: process.platform === "win32" }
const originalEnv = { ...process.env }

let server: http.Server
let base: string
let root: string
let status: number
let authorizations: (string | undefined)[]
let output: string
let errors: string
let started: number

const deps = {
  print: (text: string) => {
    output += `${text}\n`
  },
  openBrowser: async () => assert.fail("no browser"),
  startLoginProcess: () => {
    started++
  },
  codexApps: [],
}

const run = (...args: string[]) => {
  output = ""
  errors = ""
  return runMarketplaceCli([...args, "--base-url", base], deps)
}

/** What git answers for the portal's credentials, run the way tools run it. */
const fill = () =>
  new Promise<string>((resolve) => {
    const child = execFile(
      "git",
      ["credential", "fill"],
      { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }, cwd: root },
      (_, stdout, stderr) => resolve(stdout + stderr),
    )
    child.stdin!.end(`url=${base}/api/plugin-marketplace/codex.git\n\n`)
  })

function signIn() {
  const dir = path.join(root, "willow", "claude-marketplace")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, `${new URL(base).host.replace(":", "_")}.json`),
    JSON.stringify({
      clientId: "client-1",
      accessToken: "saved-access",
      expiresAt: Date.now() + 3600_000,
    }),
  )
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "willow-signin-git-"))
  process.env.WILLOW_HOME = path.join(root, "willow")
  process.env.GIT_CONFIG_GLOBAL = path.join(root, "gitconfig")
  process.env.GIT_CONFIG_NOSYSTEM = "1"
  delete process.env.SUDO_USER
  // Another helper that must never hear about this portal.
  fs.writeFileSync(
    process.env.GIT_CONFIG_GLOBAL,
    `[credential]\n\thelper = "!f() { echo $1 >> '${root}/other.log'; }; f"\n`,
  )
  status = 200
  started = 0
  authorizations = []
  output = ""
  errors = ""
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    errors += text
    return true
  })
  server = http.createServer((req, res) => {
    if (req.url === "/userinfo") return res.end("{}")
    authorizations.push(req.headers.authorization)
    res.writeHead(status).end()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  const bin = path.join(root, "bin")
  fs.mkdirSync(bin)
  const added = JSON.stringify([
    {
      name: "acme-personal",
      source: `URL: ${base}/api/plugin-marketplace/codex.git`,
    },
  ])
  fs.writeFileSync(
    path.join(bin, "codex"),
    `#!/bin/sh
echo "$*" >> "${root}/runs.log"
case "$*" in
  "plugin marketplace list --json")
    if [ -f "${root}/added" ]; then echo '${added}'; else echo '[]'; fi;;
  "plugin marketplace add "*) : > "${root}/added";;
esac
`,
    { mode: 0o755 },
  )
  process.env.PATH = `${bin}${path.delimiter}${originalEnv.PATH}`
})

afterEach(() => {
  vi.restoreAllMocks()
  server.close()
  server.closeAllConnections()
  process.env = { ...originalEnv }
  fs.rmSync(root, { recursive: true, force: true })
})

test("adds the marketplace with git using the sign-in", unix, async () => {
  signIn()
  const args = ["add", "--client", "codex", "--plugin", "demo"]
  assert.equal(await run(...args), 0, errors)
  assert.equal(await run(...args), 0, errors)
  assert.equal(
    authorizations[0],
    `Basic ${Buffer.from("willow:saved-access").toString("base64")}`,
  )
  const runs = fs.readFileSync(path.join(root, "runs.log"), "utf8")
  assert.match(
    runs,
    new RegExp(
      `plugin marketplace add ${base}/api/plugin-marketplace/codex.git\n`,
    ),
  )
  assert.match(runs, /plugin add demo@acme-personal/)

  // The copy git runs answers on its own, and nothing else is asked.
  const answer = await fill()
  assert.match(answer, /username=willow\npassword=saved-access\n/)
  assert.equal(fs.existsSync(path.join(root, "other.log")), false)
  const helpers = execFileSync(
    "git",
    ["config", "--global", "--get-all", `credential.${base}.helper`],
    { encoding: "utf8" },
  )
  assert.equal(helpers.split("\n").length, 3, "one reset, one helper")
  assert.match(helpers, /willow[/\\]plugins-cli[/\\]/)

  assert.equal(await run("logout"), 0)
  assert.doesNotMatch(await fill(), /saved-access/)
})

test("signed out, git is told to stop and a sign-in starts", async () => {
  const request = `protocol=http\nhost=${new URL(base).host}\n`
  assert.equal(await gitCredential("get", base, request, deps), 0)
  assert.equal(output, "quit=1\n")
  assert.equal(started, 1)
})

test("says nothing to another address, or to store", async () => {
  signIn()
  for (const [operation, request] of [
    ["get", "protocol=https\nhost=evil.example\n"],
    ["get", `protocol=https\nhost=${new URL(base).host}\n`],
    ["store", `protocol=http\nhost=${new URL(base).host}\n`],
  ]) {
    assert.equal(await gitCredential(operation!, base, request!, deps), 0)
  }
  assert.equal(output, "")
})

test("changes no git settings without a marketplace", unix, async () => {
  signIn()
  const before = fs.readFileSync(process.env.GIT_CONFIG_GLOBAL!, "utf8")
  for (const [code, message] of [
    [404, /turned on the plugin marketplace/],
    [401, /marketplace logout/],
    [500, /\(500\)/],
  ] as const) {
    status = code
    assert.equal(await run("add", "--client", "codex"), 1)
    assert.match(errors, message)
  }
  assert.equal(fs.readFileSync(process.env.GIT_CONFIG_GLOBAL!, "utf8"), before)
  assert.equal(fs.existsSync(path.join(root, "runs.log")), false)
})
