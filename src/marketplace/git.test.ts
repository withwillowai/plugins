import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, test, vi } from "vitest"
import { parseMarketplaceArgs, runMarketplaceCli } from "./cli.ts"
import { appCodexPaths, isRepo, readMarketplaces, repoKey } from "./git.ts"

// The fake tools are shell scripts.
const unix = { skip: process.platform === "win32" }
const originalEnv = { ...process.env }

let root: string
let output: string
let errors: string
let codexApps: string[]

const run = (client: string, ...args: string[]) => {
  output = ""
  errors = ""
  return runMarketplaceCli(
    ["add", "--client", client, "--repo", "acme/plugins", ...args],
    {
      print: (text) => {
        output += `${text}\n`
      },
      // Never the app that's really installed on this computer.
      codexApps,
    },
  )
}

/**
 * A tool that records how it was run. It lists `before` until something is
 * added, then `after`, and fails when the arguments match `fail`.
 */
function fakeTool(
  name: string,
  options: { before?: object[]; after?: object[]; fail?: string } = {},
) {
  const { before = [], after = before, fail = "never" } = options
  fs.writeFileSync(path.join(root, "before.json"), JSON.stringify(before))
  fs.writeFileSync(path.join(root, "after.json"), JSON.stringify(after))
  fs.writeFileSync(
    path.join(root, "bin", name),
    `#!/bin/sh
echo "$*" >> "${root}/runs.log"
case "$*" in *"${fail}"*) echo "fatal: https://me:s3cret@host/x denied" >&2; exit 1;; esac
case "$*" in
  "plugin marketplace list --json")
    if [ -f "${root}/added" ]; then /bin/cat "${root}/after.json"; else /bin/cat "${root}/before.json"; fi;;
  "plugin marketplace add "*) : > "${root}/added";;
esac
`,
    { mode: 0o755 },
  )
}

const runs = () =>
  fs.existsSync(path.join(root, "runs.log"))
    ? fs.readFileSync(path.join(root, "runs.log"), "utf8").trim().split("\n")
    : []

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "willow-git-"))
  codexApps = []
  fs.mkdirSync(path.join(root, "bin"))
  process.env.PATH = path.join(root, "bin")
  delete process.env.SUDO_USER
  vi.spyOn(process.stderr, "write").mockImplementation((text) => {
    errors += text
    return true
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  process.env = { ...originalEnv }
  fs.rmSync(root, { recursive: true, force: true })
})

test("parses --repo, and keeps the portal flags to the portal", () => {
  const args = ["add", "--client", "codex", "--repo", "acme/plugins"]
  assert.deepEqual(
    parseMarketplaceArgs([...args, "--plugin", "demo@tools"], { ORG: "x" }),
    {
      command: "add-git",
      client: "codex",
      repo: "acme/plugins",
      plugin: "demo",
      marketplace: "tools",
    },
  )
  for (const bad of [
    ["add", "--client", "codex"],
    ["add", "--client", "codex", "--org", "acme", "--plugin", "a@b"],
    ["add", "--client", "codex", "--org", "acme", "--user"],
    [...args, "--org", "acme"],
    [...args, "--user"],
    [...args, "--plugin", "a@b@c"],
    [...args, "--plugin", "a@"],
    ["add", "--client", "claude-desktop", "--repo", "acme/plugins"],
    ["add", "--org", "acme", "--plugin", "demo@tools"],
    ["login", "--repo", "acme/plugins"],
  ]) {
    assert.ok("error" in parseMarketplaceArgs(bad, {}), bad.join(" "))
  }
})

test("takes only an address a shell can't misread", () => {
  for (const good of [
    "acme/plugins",
    "acme/.github",
    "https://bitbucket.org/acme/plugins.git",
  ]) {
    assert.ok(isRepo(good), good)
  }
  for (const bad of [
    "acme",
    "-x/plugins",
    "acme/plugins; rm -rf /",
    "http://github.com/acme/plugins",
    "https://user:pw@github.com/acme/plugins",
    "https://github.com/acme/%PATH%",
    "https://github.com/acme/plugins?x=1",
    "git@github.com:acme/plugins.git",
  ]) {
    assert.ok(!isRepo(bad), bad)
  }
})

test("knows one repository by any of its addresses", () => {
  for (const same of [
    "acme/plugins",
    "Acme/Plugins@v1",
    "https://github.com/acme/plugins.git",
    "git@github.com:acme/plugins.git",
    "ssh://git@github.com/acme/plugins",
  ]) {
    assert.equal(repoKey(same), "github.com/acme/plugins", same)
  }
  assert.notEqual(
    repoKey("https://bitbucket.org/acme/plugins"),
    repoKey("acme/plugins"),
  )
  assert.equal(repoKey("/Users/me/plugins"), null)
})

test("reads each tool's list", () => {
  const repo = "github.com/acme/plugins"
  for (const list of [
    {
      marketplaces: [
        {
          name: "tools",
          marketplaceSource: { source: "https://github.com/acme/plugins.git" },
        },
      ],
    },
    [{ name: "tools", source: "github", repo: "acme/plugins" }],
    [{ name: "tools", source: "git", url: "git@github.com:acme/plugins.git" }],
    [{ name: "tools", source: "GitHub: acme/plugins" }],
    [{ name: "tools", source: "URL: https://github.com/acme/plugins.git" }],
  ]) {
    assert.deepEqual(readMarketplaces(JSON.stringify(list)), [
      { name: "tools", repo },
    ])
  }
  for (const list of [
    [{ name: "tools", source: "directory", path: "/x" }],
    [{ name: "tools", source: "Local: /x" }],
  ]) {
    assert.equal(readMarketplaces(JSON.stringify(list))[0]!.repo, null)
  }
})

const listed = { name: "tools", source: "GitHub: acme/plugins" }

for (const [client, program, install] of [
  ["claude-code", "claude", "install"],
  ["codex", "codex", "add"],
  ["github-copilot", "copilot", "install"],
] as const) {
  test(`${client}: adds the marketplace, then installs`, unix, async () => {
    fakeTool(program, { after: [listed] })
    assert.equal(await run(client, "--plugin", "demo@tools"), 0, errors)
    assert.deepEqual(runs(), [
      "plugin marketplace list --json",
      "plugin marketplace add acme/plugins",
      "plugin marketplace list --json",
      `plugin ${install} demo@tools`,
    ])
    assert.match(output, /Installed demo@tools/)
  })
}

test("uses the desktop app's codex when none is on PATH", unix, async () => {
  fakeTool("codex", { after: [listed] })
  const app = path.join(root, "My Apps", "codex")
  fs.mkdirSync(path.dirname(app))
  fs.renameSync(path.join(root, "bin", "codex"), app)
  codexApps = [path.join(root, "missing"), app]
  assert.equal(await run("codex", "--plugin", "demo@tools"), 0, errors)
  assert.equal(runs().at(-1), "plugin add demo@tools")
})

test("looks for the app only on macOS", () => {
  assert.equal(
    appCodexPaths("darwin", "/Users/me")[1],
    "/Users/me/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
  )
  assert.deepEqual(appCodexPaths("linux", "/home/me"), [])
})

test("refreshes a marketplace it already has", unix, async () => {
  fakeTool("codex", { before: [listed], fail: "upgrade" })
  assert.equal(await run("codex", "--plugin", "demo@tools"), 0, errors)
  assert.deepEqual(runs().slice(1), [
    "plugin marketplace upgrade tools",
    "plugin add demo@tools",
  ])
})

test("uses the name the repository gives itself", unix, async () => {
  fakeTool("claude", { after: [{ ...listed, name: "renamed" }] })
  assert.equal(await run("claude-code", "--plugin", "demo@tools"), 0, errors)
  assert.equal(runs().at(-1), "plugin install demo@renamed")
})

test("doesn't take over a name used by another source", unix, async () => {
  fakeTool("claude", {
    before: [{ name: "tools", source: "github", repo: "else/plugins" }],
  })
  assert.equal(await run("claude-code", "--plugin", "demo@tools"), 1)
  assert.match(errors, /nothing was changed/)
  assert.deepEqual(runs(), ["plugin marketplace list --json"])
})

test("explains a repository it can't read", unix, async () => {
  fakeTool("copilot", { fail: "marketplace add" })
  assert.equal(await run("github-copilot", "--plugin", "demo@tools"), 1)
  assert.match(errors, /ask your Willow admin for access/)
  assert.match(errors, /\/\/\[hidden\]@host/)
  assert.doesNotMatch(errors, /s3cret/)
  assert.equal(runs().length, 2)
})

test("without the tool, says what to run", async () => {
  assert.equal(await run("codex", "--plugin", "demo@tools"), 1)
  assert.match(errors, /codex command isn't on your PATH/)
  assert.match(errors, /codex plugin add demo@tools/)
})
