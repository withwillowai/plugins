import assert from "node:assert"
import fs from "fs"
import os from "os"
import path from "path"
import { afterEach, beforeEach, test, vi } from "vitest"
import {
  addToDesktop,
  addToDesktopConfig,
  claudeDesktopDir,
  desktopEntry,
  policyKeys,
} from "./desktop.ts"

const SERVER = "https://acme.withwillow.ai"
const PROGRAM = "/usr/local/willow/willow-claude-marketplace"
const entry = desktopEntry(SERVER, PROGRAM)

let dir: string
let file: string
let output: string

const write = (target: string, value: unknown) => {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(
    target,
    typeof value === "string" ? value : JSON.stringify(value),
  )
}
const read = () => JSON.parse(fs.readFileSync(file, "utf8"))

function configure(
  config: unknown = { inferenceProvider: "bedrock" },
  appliedId = "abc-123",
) {
  write(path.join(dir, "configLibrary", "_meta.json"), { appliedId })
  file = path.join(dir, "configLibrary", "abc-123.json")
  write(file, config)
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "willow-desktop-"))
  // A sign-in already on this computer, so nothing opens a browser.
  vi.stubEnv("WILLOW_HOME", path.join(dir, "willow"))
  output = ""
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    output += text
    return true
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  fs.rmSync(dir, { recursive: true, force: true })
})

test("gives Claude Desktop an address it accepts", () => {
  const url = new URL(entry.url)
  assert.strictEqual(url.search + url.hash + url.username, "")
  assert.strictEqual(url.protocol, "https:")
})

test("repairs the entry that 1.0.0 wrote", () => {
  const broken = {
    ...entry,
    url: `${entry.url}?client=claude-desktop-inference`,
  }
  configure({ allowedPluginMarketplaces: [broken] })

  assert.strictEqual(addToDesktopConfig(dir, entry).status, "written")
  assert.deepStrictEqual(read().allowedPluginMarketplaces, [entry])
})

test("adds the marketplace and keeps everything else", () => {
  const other = {
    source: "url",
    url: "https://plugins.example.com/marketplace.json",
  }
  configure({
    inferenceProvider: "bedrock",
    allowedPluginMarketplaces: [other],
  })
  const before = fs.readFileSync(file, "utf8")

  assert.strictEqual(addToDesktopConfig(dir, entry).status, "written")
  assert.deepStrictEqual(read(), {
    inferenceProvider: "bedrock",
    allowedPluginMarketplaces: [other, entry],
  })
  assert.strictEqual(fs.readFileSync(`${file}.willow-backup`, "utf8"), before)
  assert.strictEqual(addToDesktopConfig(dir, entry).status, "unchanged")
})

test.skipIf(process.platform === "win32")(
  "only the user can read the backup",
  () => {
    configure()
    fs.chmodSync(file, 0o644)

    addToDesktopConfig(dir, entry)
    assert.strictEqual(fs.statSync(`${file}.willow-backup`).mode & 0o777, 0o600)
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o644)
  },
)

test("updates its own entry, in a list written as a string", () => {
  const old = {
    ...entry,
    url: entry.url.split("?")[0],
    credentialHelper: "/old",
    name: "kept",
  }
  configure({ allowedPluginMarketplaces: JSON.stringify([old]) })

  addToDesktopConfig(dir, entry)
  assert.deepStrictEqual(JSON.parse(read().allowedPluginMarketplaces), [
    { ...entry, name: "kept" },
  ])
})

test("leaves what it does not understand", () => {
  for (const config of ["{ nope", "[]", '{"allowedPluginMarketplaces":{}}']) {
    configure(config)
    assert.strictEqual(addToDesktopConfig(dir, entry).status, "invalid")
    assert.strictEqual(fs.readFileSync(file, "utf8"), config)
  }
  configure({}, "../../outside")
  assert.strictEqual(addToDesktopConfig(dir, entry).status, "invalid")
})

test("says when third-party inference is not set up", () => {
  assert.strictEqual(addToDesktopConfig(dir, entry).status, "not-set-up")
})

test("app behavior keys leave the local settings in charge", () => {
  assert.deepStrictEqual(
    policyKeys(["disableAutoUpdates", "releaseChannel"]),
    [],
  )
  assert.deepStrictEqual(
    policyKeys(["disableAutoUpdates", "inferenceProvider"]),
    ["inferenceProvider"],
  )
})

test("finds Claude's folder on each platform", () => {
  assert.strictEqual(
    claudeDesktopDir("darwin", {}, "/Users/sam"),
    "/Users/sam/Library/Application Support/Claude-3p",
  )
  assert.strictEqual(
    claudeDesktopDir("linux", {}, "/home/sam"),
    "/home/sam/.config/Claude-3p",
  )
  assert.strictEqual(
    claudeDesktopDir("win32", { LOCALAPPDATA: "C:\\Local" }, "C:\\Users\\sam"),
    "C:\\Local\\Claude-3p",
  )
})

// A portal that can't be reached: the setup stands, Claude asks to sign in later.
const offline = () => {
  vi.stubGlobal("fetch", async () => {
    throw new Error("offline")
  })
  return deps()
}

const deps = (managedKeys: string[] = [], canDrop = true) => ({
  becomeInvokingUser: () => canDrop,
  claudeDesktop: () => ({ dir, managedKeys }),
  print: (text: string) => void (output += `${text}\n`),
  openBrowser: async () => assert.fail("opened a browser"),
  startLoginProcess: () => assert.fail("started a sign-in"),
})

test("changes nothing on a computer the company manages", async () => {
  configure()
  const before = fs.readFileSync(file, "utf8")

  assert.strictEqual(
    await addToDesktop(SERVER, PROGRAM, deps(["inferenceProvider"])),
    1,
  )
  assert.strictEqual(fs.readFileSync(file, "utf8"), before)
  assert.match(output, /Ask IT to add this/)
})

test("changes nothing when it cannot give up root", async () => {
  configure()
  const before = fs.readFileSync(file, "utf8")

  assert.strictEqual(await addToDesktop(SERVER, PROGRAM, deps([], false)), 1)
  assert.strictEqual(fs.readFileSync(file, "utf8"), before)
})

test("leaves installing to the person when asked", async () => {
  configure()

  assert.strictEqual(await addToDesktop(SERVER, PROGRAM, offline(), true), 0)
  assert.strictEqual(
    read().allowedPluginMarketplaces[0].installationPreference,
    "available",
  )
  assert.match(output, /install your plugins from Plugins/)
})
