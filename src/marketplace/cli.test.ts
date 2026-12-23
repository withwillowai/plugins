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
import {
  artifactKey,
  installDir,
  parseMarketplaceArgs,
  runMarketplaceCli,
  type MarketplaceDeps,
} from "./cli.ts"

const bin = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "cli.ts",
)
// The fake program is a shell script and ownership is checked, so these need
// macOS or Linux.
const unix = { skip: process.platform === "win32" }
const portal = "https://acme.withwillow.ai"

const keys = crypto.generateKeyPairSync("ed25519")
const publicKey = Buffer.from(
  keys.publicKey.export({ format: "jwk" }).x!,
  "base64url",
).toString("base64")

const program = (version: string) => `#!/bin/sh\necho ${version}\n`
const sha256 = (data: string) =>
  crypto.createHash("sha256").update(data).digest("hex")

let server: http.Server
let base: string
let root: string
let files: Record<string, string>
let requests: string[]
let output: string
let errors: string
let deps: Partial<MarketplaceDeps>

/** Publishes a release the way the scanner does: manifest, then signature. */
function release(
  version = "1.4.0",
  artifact: { url?: string; sha256?: string } | null = {},
) {
  const body = program(version)
  const manifest = JSON.stringify({
    version,
    artifacts: artifact && {
      [artifactKey(process.platform, process.arch)]: {
        url: `${base}/program`,
        sha256: sha256(body),
        ...artifact,
      },
    },
  })
  files = {
    "/latest.json": manifest,
    "/latest.json.sig": `${crypto
      .sign(null, Buffer.from(manifest), keys.privateKey)
      .toString("base64")}\n`,
    "/program": body,
  }
}

function run(...argv: string[]) {
  output = ""
  errors = ""
  requests = []
  return runMarketplaceCli(argv, deps)
}

const install = (...flags: string[]) =>
  run("install", "--base-url", portal, ...flags)

const systemFile = (suffix = "") =>
  path.join(deps.systemDir!, `willow-claude-marketplace${suffix}`)
const read = (file: string) => fs.readFileSync(file, "utf8")
const mode = (file: string) => fs.statSync(file).mode & 0o777

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "willow marketplace "))
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    errors += text
    return true
  })
  server = http.createServer((req, res) => {
    requests.push(req.url!)
    const body = files[req.url!]
    res.writeHead(body === undefined ? 404 : 200, { Connection: "close" })
    res.end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  deps = {
    print: (text) => {
      output += `${text}\n`
    },
    manifestUrl: `${base}/latest.json`,
    publicKey,
    systemDir: path.join(root, "system"),
    userDir: path.join(root, "user", "bin"),
    // The person running the tests stands in for root.
    adminUid: process.getuid?.() ?? 0,
  }
  release()
})

afterEach(() => {
  vi.restoreAllMocks()
  server.close()
  fs.rmSync(root, { recursive: true, force: true })
})

test("parseMarketplaceArgs needs a command and an https portal", () => {
  assert.deepEqual(parseMarketplaceArgs(["install", "--org", "acme"], {}), {
    command: "install",
    server: "https://acme.mcp-s.com",
    user: false,
  })
  assert.deepEqual(
    parseMarketplaceArgs(
      ["install", "--base-url=https://acme.example/x", "--user"],
      {},
    ),
    { command: "install", server: "https://acme.example", user: true },
  )
  assert.deepEqual(
    parseMarketplaceArgs(["token", "--base-url", "http://127.0.0.2:8/x"], {}),
    {
      command: "token",
      server: "http://127.0.0.2:8",
    },
  )
  assert.deepEqual(parseMarketplaceArgs(["uninstall", "--user"], {}), {
    command: "uninstall",
    user: true,
  })
  for (const argv of [
    [],
    ["print"],
    ["token"],
    ["token", "--org", "acme", "--user"],
    ["login", "--base-url", "https://a$(id).example"],
    ["install"],
    ["install", "--base-url"],
    ["install", "--base-url", "http://acme.example"],
    ["install", "--base-url", "ftp://localhost"],
    ["install", "--org", "acme", "--force"],
  ]) {
    assert.ok("error" in parseMarketplaceArgs(argv, {}), argv.join(" "))
  }
})

test("locations and artifact names per platform", () => {
  const env = { LOCALAPPDATA: "C:\\Users\\jane\\AppData\\Local" }
  assert.equal(installDir(false, "darwin", {}), "/usr/local/willow")
  assert.equal(
    installDir(true, "linux", {}, "/home/jane"),
    "/home/jane/.willow/bin",
  )
  assert.equal(installDir(false, "win32", {}), "C:\\Program Files\\Willow")
  assert.equal(
    installDir(true, "win32", env),
    "C:\\Users\\jane\\AppData\\Local\\Willow\\bin",
  )

  assert.equal(artifactKey("darwin", "arm64"), "marketplace-helper-darwin")
  assert.equal(artifactKey("linux", "x64"), "marketplace-helper-linux-amd64")
  assert.equal(
    artifactKey("win32", "arm64"),
    "marketplace-helper-windows-arm64",
  )
  assert.throws(() => artifactKey("linux", "ia32"))
})

test(
  "installs the program, its settings and prints Claude's",
  unix,
  async () => {
    assert.equal(await install(), 0, errors)
    assert.equal(read(systemFile()), program("1.4.0"))
    assert.equal(mode(systemFile()), 0o755)
    assert.equal(mode(deps.systemDir!), 0o755)
    assert.equal(mode(systemFile(".json")), 0o644)
    assert.deepEqual(JSON.parse(read(systemFile(".json"))), { server: portal })
    assert.deepEqual(fs.readdirSync(deps.systemDir!).sort(), [
      "willow-claude-marketplace",
      "willow-claude-marketplace.json",
    ])

    const [desktop, code] = output
      .match(/^\{$[\s\S]*?^\}$/gm)!
      .map((json) => JSON.parse(json))
    const url = `${portal}/api/claude-marketplace/marketplace.json`
    assert.deepEqual(desktop, {
      allowedPluginMarketplaces: [
        {
          source: "url",
          url: `${url}?client=claude-desktop-inference`,
          credentialKind: "credentialHelper",
          credentialHelper: systemFile(),
          installationPreference: "auto_install",
        },
      ],
    })
    assert.equal(code.extraKnownMarketplaces["acme-personal"].autoUpdate, true)
    assert.deepEqual(code.extraKnownMarketplaces["acme-personal"].source, {
      source: "url",
      url: `${url}?client=claude-code`,
      headersHelper: `npx -y @willowai/plugins@latest marketplace token --base-url ${portal}`,
    })
    assert.ok(
      output.includes(
        `npx -y @willowai/plugins@latest marketplace login --base-url ${portal}`,
      ),
    )
  },
)

test("--user installs for one person without admin rights", unix, async () => {
  deps.adminUid = process.getuid!() + 1
  assert.equal(await install("--user"), 0, errors)
  const file = path.join(deps.userDir!, "willow-claude-marketplace")
  assert.equal(read(file), program("1.4.0"))
  assert.equal(mode(`${file}.json`), 0o644)
  assert.equal(fs.existsSync(deps.systemDir!), false)

  assert.equal(await run("uninstall", "--user"), 0, errors)
  assert.deepEqual(fs.readdirSync(deps.userDir!), [])
  assert.equal(await run("uninstall", "--user"), 0)
  assert.match(output, /Nothing to remove/)
})

test(
  "a system install without admin rights says what to do",
  unix,
  async () => {
    deps.adminUid = process.getuid!() + 1
    assert.equal(await install(), 1)
    assert.match(errors, /with sudo, or add --user/)
    assert.equal(fs.existsSync(deps.systemDir!), false)
    assert.ok(!requests.includes("/program"))
  },
)

const notRoot = { skip: unix.skip || process.getuid?.() === 0 }

test("a folder that can't be written to says what to do", notRoot, async () => {
  fs.mkdirSync(deps.systemDir!)
  fs.writeFileSync(systemFile(), "")
  fs.chmodSync(deps.systemDir!, 0o500)
  try {
    assert.equal(await run("uninstall"), 1)
    assert.match(errors, /with sudo, or add --user/)
  } finally {
    fs.chmodSync(deps.systemDir!, 0o700)
  }
})

test("upgrades an older program and never downgrades", unix, async () => {
  release("1.4.0")
  assert.equal(await install(), 0, errors)
  release("1.10.0")
  assert.equal(await install(), 0, errors)
  assert.equal(read(systemFile()), program("1.10.0"))

  for (const version of ["1.10.0", "1.9.9"]) {
    release(version)
    assert.equal(await install(), 0, errors)
    assert.equal(read(systemFile()), program("1.10.0"))
    assert.match(output, /1\.10\.0 is already installed/)
    assert.match(output, /allowedPluginMarketplaces/)
    assert.ok(!requests.includes("/program"))
  }
})

test(
  "keeping a program needs admin only to change the portal",
  unix,
  async () => {
    assert.equal(await install(), 0, errors)
    deps.adminUid = process.getuid!() + 1
    // Not owned by "root" any more, so it isn't trusted and needs replacing.
    assert.equal(await install(), 1)

    deps.adminUid = process.getuid!()
    assert.equal(await run("install", "--org", "other"), 0, errors)
    assert.deepEqual(JSON.parse(read(systemFile(".json"))), {
      server: "https://other.mcp-s.com",
    })
    assert.ok(!requests.includes("/program"))
  },
)

test("replaces a system program that others can change", unix, async () => {
  assert.equal(await install(), 0, errors)
  const marker = path.join(root, "ran")
  fs.writeFileSync(systemFile(), `#!/bin/sh\ntouch '${marker}'\necho 9.9.9\n`)
  fs.chmodSync(systemFile(), 0o777)
  assert.equal(await install(), 0, errors)
  assert.equal(fs.existsSync(marker), false)
  assert.equal(read(systemFile()), program("1.4.0"))
  assert.equal(mode(systemFile()), 0o755)
})

test("installs nothing from a release it can't trust", unix, async () => {
  const cases: [string, RegExp, () => void][] = [
    [
      "tampered manifest",
      /signature is not valid/,
      () => {
        files["/latest.json"] = files["/latest.json"]!.replace("1.4.0", "9.0.0")
      },
    ],
    [
      "another key",
      /signature is not valid/,
      () => {
        const other = crypto.generateKeyPairSync("ed25519")
        files["/latest.json.sig"] = crypto
          .sign(null, Buffer.from(files["/latest.json"]!), other.privateKey)
          .toString("base64")
      },
    ],
    ["no signature", /status 404/, () => delete files["/latest.json.sig"]],
    [
      "wrong sha256",
      /doesn't match its sha256/,
      () => {
        files["/program"] = program("6.6.6")
      },
    ],
    [
      "no sha256",
      /doesn't match its sha256/,
      () => release("1.4.0", { sha256: undefined }),
    ],
    [
      "http download",
      /must use https/,
      () => release("1.4.0", { url: "http://releases.invalid/program" }),
    ],
    [
      "no program yet",
      /doesn't include the sign-in program yet/,
      () => release("1.4.0", null),
    ],
  ]
  for (const [name, message, breakIt] of cases) {
    release()
    breakIt()
    assert.equal(await install(), 1, name)
    assert.match(errors, message, name)
    assert.equal(fs.existsSync(deps.systemDir!), false, name)
  }
})

test("the built-in signing key is the only one trusted by default", async () => {
  delete deps.publicKey
  assert.equal(await install("--user"), 1)
  assert.match(errors, /signature is not valid/)
  assert.equal(fs.existsSync(deps.userDir!), false)
})

test(
  "the willow-plugins binary routes to the marketplace command",
  unix,
  async () => {
    const dir = path.join(root, ".willow", "bin")
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, "willow-claude-marketplace.json"), "{}")
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [bin, "marketplace", "uninstall", "--user"],
      { env: { ...process.env, HOME: root } },
    )
    assert.match(stdout, /^Removed /)
    assert.deepEqual(fs.readdirSync(dir), [])
  },
)

test("parseMarketplaceArgs picks the client for add", () => {
  const add = ["add", "--org", "acme"]
  const server = "https://acme.mcp-s.com"
  assert.deepEqual(parseMarketplaceArgs(add, {}), {
    command: "add",
    server,
    plugin: undefined,
  })
  assert.deepEqual(
    parseMarketplaceArgs([...add, "--client", "claude-desktop", "--user"], {}),
    {
      command: "add-desktop",
      server,
      user: true,
      available: false,
    },
  )
  for (const flags of [
    ["--client", "cursor"],
    ["--user"],
    ["--available"],
    ["--client", "claude-desktop", "--plugin", "tools"],
  ]) {
    assert.ok(
      "error" in parseMarketplaceArgs([...add, ...flags], {}),
      flags.join(" "),
    )
  }
})

test(
  "add --client claude-desktop installs the program and adds the marketplace",
  notRoot,
  async () => {
    const desktop = path.join(root, "Claude-3p")
    const library = path.join(desktop, "configLibrary")
    fs.mkdirSync(library, { recursive: true })
    fs.writeFileSync(path.join(library, "_meta.json"), '{"appliedId":"one"}')
    fs.writeFileSync(
      path.join(library, "one.json"),
      '{"inferenceProvider":"bedrock"}',
    )
    vi.stubEnv("WILLOW_HOME", path.join(root, "willow"))
    deps.becomeInvokingUser = () => true
    deps.claudeDesktop = () => ({ dir: desktop, managedKeys: [] })
    deps.openBrowser = async () => assert.fail("opened a browser")

    // This portal answers 404 to the sign-in, which doesn't undo the setup.
    const code = await run(
      "add",
      "--client",
      "claude-desktop",
      "--base-url",
      base,
      "--user",
    )
    vi.unstubAllEnvs()

    assert.equal(code, 0, errors)
    const program = path.join(deps.userDir!, "willow-claude-marketplace")
    const config = JSON.parse(read(path.join(library, "one.json")))
    assert.equal(config.inferenceProvider, "bedrock")
    assert.equal(config.allowedPluginMarketplaces[0].credentialHelper, program)
    assert.ok(fs.existsSync(program))
    assert.match(errors, /Claude will ask you to sign in/)
    assert.match(output, /open it again/)
    // Only this command's own lines, not the settings IT would deploy.
    assert.doesNotMatch(output, /extraKnownMarketplaces/)
  },
)
