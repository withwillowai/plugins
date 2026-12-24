/**
 * Makes git sign in to a portal's marketplace repository with the Willow
 * sign-in, for tools that install from git (Codex, GitHub Copilot CLI).
 *
 * git runs the helper whenever the tool updates, also from a desktop app that
 * has a short PATH and no npx. So the helper is a copy of this package in the
 * Willow folder, started by the full path of node.
 */
import fs from "fs"
import path from "path"
import { fileURLToPath } from "url"
import { findProgram, runProgram } from "./add.ts"
import { willowHome } from "./signin.ts"

/** This package's compiled folder: `dist`, or `src` when run from source. */
const codeDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const extension = path.extname(fileURLToPath(import.meta.url))

/** Copies this package where it stays, and returns its command line file. */
export function keepCopy(home: string = willowHome()): string {
  const dir = path.join(home, "plugins-cli")
  const code = path.join(dir, path.basename(codeDir))
  if (path.resolve(codeDir) !== path.resolve(code)) {
    fs.rmSync(dir, { recursive: true, force: true })
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.cpSync(codeDir, code, {
      recursive: true,
      filter: (file) => !/\.test\.[jt]s$/.test(file),
    })
    fs.copyFileSync(
      path.join(codeDir, "..", "package.json"),
      path.join(dir, "package.json"),
    )
  }
  return path.join(code, `cli${extension}`)
}

/** Quoted for the shell git runs a `!` helper with. */
const quoted = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`

const key = (server: string) => `credential.${server}.helper`

async function gitConfig(args: string[]) {
  const git = findProgram("git")
  if (!git) throw new Error("git isn't installed; install it and try again")
  return runProgram(git, ["config", "--global", ...args], process.env)
}

export async function addGitSignIn(server: string) {
  // A node that survives upgrades: the one on PATH, not the versioned folder
  // this process runs from.
  const node = findProgram("node") ?? process.execPath
  const helper = `!${quoted(node)} ${quoted(keepCopy())} marketplace git-credential --base-url ${server}`
  // The empty entry drops the other helpers for this address, so none of them
  // saves the token.
  for (const args of [
    ["--replace-all", key(server), ""],
    ["--add", key(server), helper],
  ]) {
    const { ok, output } = await gitConfig(args)
    if (!ok) throw new Error(`Couldn't change your git settings:\n${output}`)
  }
}

export async function removeGitSignIn(server: string) {
  // Fails when there is nothing to remove.
  await gitConfig(["--unset-all", key(server)]).catch(() => undefined)
}
