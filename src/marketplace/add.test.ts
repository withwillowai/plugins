import assert from "node:assert/strict"
import fs from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, test, vi } from "vitest"
import { findProgram, programInvocation } from "./add.ts"
import { parseMarketplaceArgs, runMarketplaceCli } from "./cli.ts"

// The fake `claude` is a shell script.
const unix = { skip: process.platform === "win32" }
const originalEnv = { ...process.env }

let server: http.Server
let base: string
let root: string
let settingsFile: string
let catalog: { status: number; body: unknown }
let catalogRequests: string[]
let output: string
let errors: string

const run = (...args: string[]) => {
  output = ""
  errors = ""
  return runMarketplaceCli(["add", "--base-url", base, ...args], {
    print: (text) => {
      output += `${text}\n`
    },
    openBrowser: async () => assert.fail("already signed in"),
    startLoginProcess: () => assert.fail("add waits for the sign-in itself"),
  })
}

const entry = () => ({
  source: {
    source: "url",
    url: `${base}/api/claude-marketplace/marketplace.json?client=claude-code`,
    headersHelper: `npx -y @willowai/plugins@latest marketplace token --base-url ${base}`,
  },
  autoUpdate: true,
})

const settings = () => JSON.parse(fs.readFileSync(settingsFile, "utf8"))

function writeSettings(content: string | object) {
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true })
  fs.writeFileSync(
    settingsFile,
    typeof content === "string" ? content : JSON.stringify(content),
  )
}

/** A `claude` that records how it was run, and fails when `fail` matches. */
function fakeClaude(fail = "never") {
  const bin = path.join(root, "bin")
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(
    path.join(bin, "claude"),
    `#!/bin/sh
echo "sync=$CLAUDE_CODE_SYNC_PLUGIN_INSTALL $*" >> "${root}/claude.log"
case "$*" in *"${fail}"*) echo "Bearer secret-token was refused" >&2; exit 1;; esac
`,
    { mode: 0o755 },
  )
  process.env.PATH = bin
}

const claudeRuns = () =>
  fs.existsSync(path.join(root, "claude.log"))
    ? fs.readFileSync(path.join(root, "claude.log"), "utf8").trim().split("\n")
    : []

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "willow-add-"))
  process.env.WILLOW_HOME = path.join(root, "willow")
  process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude")
  process.env.PATH = path.join(root, "bin")
  delete process.env.CLAUDE_CODE_SYNC_PLUGIN_INSTALL
  settingsFile = path.join(root, "claude", "settings.json")
  catalog = {
    status: 200,
    body: {
      name: "acme-personal",
      plugins: [
        { name: "demo", description: "Line one\nline\u001b[31m two" },
        { name: "other" },
        { name: "bad name; rm -rf /" },
      ],
    },
  }
  catalogRequests = []
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    errors += text
    return true
  })
  server = http.createServer((req, res) => {
    if (req.url === "/userinfo") return res.end("{}")
    catalogRequests.push(`${req.url} ${req.headers.authorization}`)
    res.writeHead(catalog.status).end(JSON.stringify(catalog.body))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  base = `http://127.0.0.1:${port}`

  const dir = path.join(root, "willow", "claude-marketplace")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, `127.0.0.1_${port}.json`),
    JSON.stringify({
      clientId: "client-1",
      accessToken: "saved-access",
      expiresAt: Date.now() + 3600_000,
    }),
  )
})

afterEach(() => {
  vi.restoreAllMocks()
  server.close()
  server.closeAllConnections()
  process.env = { ...originalEnv }
  fs.rmSync(root, { recursive: true, force: true })
})

test("parses add and its --plugin", () => {
  const args = ["add", "--org", "acme", "--plugin=demo"]
  assert.deepEqual(parseMarketplaceArgs(args, {}), {
    command: "add",
    server: "https://acme.mcp-s.com",
    plugin: "demo",
  })
  for (const bad of [
    ["add", "--org", "acme", "--plugin"],
    ["add", "--org", "acme", "--plugin", "a b"],
    ["add", "--org", "acme", "--plugin", "a;b"],
    ["login", "--org", "acme", "--plugin", "demo"],
    ["add", "--org", "acme", "--user"],
  ]) {
    assert.ok("error" in parseMarketplaceArgs(bad, {}), bad.join(" "))
  }
})

test("adds the marketplace and installs the plugin, twice", unix, async () => {
  fakeClaude()
  assert.equal(await run("--plugin", "demo"), 0, errors)
  assert.deepEqual(settings(), {
    extraKnownMarketplaces: { "acme-personal": entry() },
  })
  assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600)
  // Not a Claude app's name, so the portal doesn't mark one as connected.
  assert.deepEqual(catalogRequests, [
    "/api/claude-marketplace/marketplace.json?client=setup Bearer saved-access",
  ])
  const [register, update, install] = claudeRuns()
  assert.match(register!, /^sync=1 --setting-sources user .* -p \/usage$/)
  assert.equal(update, "sync= plugin marketplace update acme-personal")
  assert.equal(install, "sync= plugin install demo@acme-personal")
  assert.match(output, /Installed demo@acme-personal/)

  const written = fs.statSync(settingsFile).ino
  assert.equal(await run("--plugin", "demo"), 0, errors)
  assert.match(output, /is already in/)
  assert.equal(fs.statSync(settingsFile).ino, written)
})

test("lists the plugins when none was asked for", unix, async () => {
  fakeClaude()
  assert.equal(await run(), 0, errors)
  assert.match(output, / {2}demo - Line one line\[31m two\n {2}other\n/)
  assert.doesNotMatch(output, /rm -rf/)
  assert.match(output, /claude plugin install <plugin>@acme-personal/)
  assert.equal(claudeRuns().length, 2)
})

test("an unknown plugin changes nothing", unix, async () => {
  fakeClaude()
  assert.equal(await run("--plugin", "nope"), 1)
  assert.match(errors, /no plugin "nope"[\s\S]* demo/)
  assert.equal(fs.existsSync(settingsFile), false)
  assert.deepEqual(claudeRuns(), [])
})

test("without claude, says what to run inside it", async () => {
  assert.equal(await run("--plugin", "demo"), 1)
  assert.match(errors, /isn't on your PATH/)
  assert.match(output, /restart it[\s\S]*\/plugin install demo@acme-personal/)
  assert.equal(await run(), 0)
  assert.match(output, /\/plugin install <plugin>@acme-personal/)
  assert.ok(settings().extraKnownMarketplaces["acme-personal"])
})

test("a claude step that fails is explained", unix, async () => {
  fakeClaude("plugin install")
  assert.equal(await run("--plugin", "demo"), 1)
  assert.match(errors, /"claude plugin install demo@acme-personal" failed/)
  assert.match(errors, /Bearer \[hidden\] was refused/)
  assert.match(output, /\/plugin install demo@acme-personal/)
})

test("keeps the other settings, layout and permissions", unix, async () => {
  const other = { source: { source: "github", repo: "acme/plugins" } }
  writeSettings(
    `{\n\t"model": "opus",\n\t"extraKnownMarketplaces": {\n\t\t"other": ${JSON.stringify(other)},\n\t\t"acme-personal": {\n\t\t\t"source": { "source": "url", "url": "${base}/api/claude-marketplace/marketplace.json" },\n\t\t\t"installLocation": "x"\n\t\t}\n\t}\n}\n`,
  )
  fs.chmodSync(settingsFile, 0o640)
  assert.equal(await run(), 0, errors)
  assert.deepEqual(settings(), {
    model: "opus",
    extraKnownMarketplaces: {
      other,
      "acme-personal": { ...entry(), installLocation: "x" },
    },
  })
  assert.match(
    fs.readFileSync(settingsFile, "utf8"),
    /^\{\n\t"model"[\s\S]*\}\n$/,
  )
  assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o640)
})

test("writes through a linked settings file", unix, async () => {
  const real = path.join(root, "dotfiles.json")
  fs.writeFileSync(real, "{}")
  fs.mkdirSync(path.dirname(settingsFile), { recursive: true })
  fs.symlinkSync(real, settingsFile)
  assert.equal(await run(), 0, errors)
  assert.ok(fs.lstatSync(settingsFile).isSymbolicLink())
  assert.ok(JSON.parse(fs.readFileSync(real, "utf8")).extraKnownMarketplaces)
})

test("leaves a settings file it can't merge into alone", unix, async () => {
  fakeClaude()
  for (const content of [
    "{ // comment\n}",
    "",
    "[]",
    '{ "extraKnownMarketplaces": [] }',
  ]) {
    writeSettings(content)
    assert.equal(await run(), 1, content)
    assert.match(errors, /left as it is/)
    assert.match(errors, /"headersHelper": "npx -y/)
    assert.equal(fs.readFileSync(settingsFile, "utf8"), content)
  }
  assert.deepEqual(claudeRuns(), [])
})

test("doesn't take over a marketplace at another address", async () => {
  for (const source of [
    { source: "url", url: "https://user:pw@else.example/m.json?key=s3cret" },
    { source: "github", repo: "acme/plugins" },
  ]) {
    const content = { extraKnownMarketplaces: { "acme-personal": { source } } }
    writeSettings(content)
    assert.equal(await run(), 1)
    assert.match(errors, /already has a marketplace named "acme-personal"/)
    assert.doesNotMatch(errors, /s3cret|pw@/)
    assert.deepEqual(settings(), content)
  }
})

test("says why the marketplace couldn't be read", async () => {
  for (const [status, body, message] of [
    [404, {}, /turned on the Claude plugin marketplace/],
    [401, {}, /marketplace logout/],
    [500, {}, /\(500\)/],
    [200, { name: "../x", plugins: [] }, /can read/],
  ] as const) {
    catalog = { status, body }
    assert.equal(await run(), 1)
    assert.match(errors, message)
    assert.equal(fs.existsSync(settingsFile), false)
  }
})

test("refuses to run under sudo", unix, async () => {
  vi.spyOn(process as Required<NodeJS.Process>, "getuid").mockReturnValue(0)
  process.env.SUDO_USER = "someone"
  assert.equal(await run(), 1)
  assert.match(errors, /without sudo/)
  assert.deepEqual(catalogRequests, [])
})

test("finds claude, but not one in a project", unix, () => {
  fakeClaude()
  const project = path.join(root, "node_modules", ".bin")
  fs.mkdirSync(project, { recursive: true })
  fs.copyFileSync(path.join(root, "bin", "claude"), `${project}/claude`)
  const found = path.join(root, "bin", "claude")
  const PATH = [project, "bin", "", path.join(root, "bin")].join(":")
  assert.equal(findProgram("claude", { PATH }), found)
  assert.equal(findProgram("claude", { PATH: `${project}:.` }), null)
})

test("runs claude.cmd through cmd.exe on Windows", () => {
  const cmd = "C:\\Users\\a b\\AppData\\Roaming\\npm\\claude.cmd"
  const args = ["plugin", "install", "demo@acme-personal"]
  const windows = programInvocation(cmd, args, "win32", {})
  assert.equal(windows.file, "C:\\Windows\\System32\\cmd.exe")
  assert.deepEqual(windows.args, [
    "/d",
    "/s",
    "/c",
    `""${cmd}" "plugin" "install" "demo@acme-personal""`,
  ])
  assert.equal(windows.windowsVerbatimArguments, true)
  assert.equal(programInvocation("C:\\claude.exe", args, "win32").args, args)
})
