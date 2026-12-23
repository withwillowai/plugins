#!/usr/bin/env node
import { createRequire } from "module"
import { MARKETPLACE_USAGE, runMarketplaceCli } from "./marketplace/cli.ts"

const USAGE = `Usage: willow-plugins <command>

Commands:
  marketplace   Your company's Willow plugin marketplace for Claude

Options:
  -h, --help
  -v, --version

${MARKETPLACE_USAGE}`

const [command, ...args] = process.argv.slice(2)

// stdout belongs to whoever reads the command: Claude parses \`marketplace token\`.
if (command === "marketplace") {
  process.exitCode = await runMarketplaceCli(args)
} else if (command === "--version" || command === "-v") {
  const { version } = createRequire(import.meta.url)("../package.json") as {
    version: string
  }
  console.log(version)
} else if (command === "--help" || command === "-h") {
  console.log(USAGE)
} else {
  console.error(command ? `Unknown command "${command}"\n\n${USAGE}` : USAGE)
  process.exitCode = 2
}
