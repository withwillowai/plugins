# @willowai/plugins

Set up your company's private plugin marketplace from
[Willow](https://withwillow.ai). Your admin turns the marketplace on in Willow,
and the Willow portal shows the command already filled in. You need Node.js 18
or newer.

There are two kinds of marketplace: one your company keeps in a git repository
(Claude Code, Codex, GitHub Copilot CLI), and one Willow serves to each user from
the portal (Claude Code, Claude Desktop, Codex, GitHub Copilot CLI).

## From your company's git repository

```bash
npx -y @willowai/plugins@latest marketplace add --client codex --repo acme/plugins --plugin demo@acme-marketplace
```

`--client` is `claude-code`, `codex` or `github-copilot`. It adds the repository
to that tool if it isn't there yet, refreshes it if it is, and installs the
plugin, using the tool's own `plugin` commands. On macOS, `--client codex` also
works with only the ChatGPT desktop app installed: it uses the `codex` inside the
app, and the app and the command line share their plugins. `--repo` is `owner/repo` on
GitHub or an https git URL. You need to be able to read it with git: the command
doesn't sign you in to it.

The part after `@` in `--plugin` is the marketplace's name. When the tool
already has that name from somewhere else, nothing is changed. Without
`--plugin` the marketplace is added and you're told how to install from it.
Cursor isn't here: an admin imports the repository in the Cursor dashboard.

## The marketplace Willow serves

It holds the plugins your own groups give you, and you don't need git access to
anything.

### Codex and GitHub Copilot CLI

```bash
npx -y @willowai/plugins@latest marketplace add --client codex --base-url https://acme.withwillow.ai --plugin demo
```

`--client` is `codex` or `github-copilot`. It signs you in, adds your
marketplace to the tool and installs the plugin. These tools install from git, so
Willow serves your marketplace as a read-only repository, and the command tells
git to use your Willow sign-in for that one address. It copies itself to
`~/.willow/plugins-cli` for that and adds a `credential.<address>.helper` entry
to your global git config. `marketplace logout` removes the entry and the
sign-in. Codex (and the ChatGPT desktop app) updates the plugins by itself when
it starts; for Copilot, run the command again.

Claude Code signs in with this package. Claude Desktop on your own model
provider ("third-party inference") needs a program installed, which one command
does. Signing in once works for both on the same computer.

You sign in once. The sign-in can only download your plugins, so it renews by
itself, without your organization's session limits, until you sign out or lose
access. If it ever stops working, a browser tab asks you to sign in again, at
most once a day.

### Claude Code

Nothing to install and no admin rights. Run this once, without `sudo`:

```bash
npx -y @willowai/plugins@latest marketplace add --base-url https://acme.withwillow.ai
```

It signs you in (if you aren't already), reads your marketplace's name and
plugins, adds it to `extraKnownMarketplaces` in your Claude Code settings
(`~/.claude/settings.json`, or `$CLAUDE_CONFIG_DIR/settings.json`) with
auto-update on, and has the `claude` command register it. Add `--plugin <name>`
to install a plugin too; without it, the command lists the plugins and how to
install one. Restart Claude Code, or run `/reload-plugins` in it, to use a
plugin you installed.

Running it again is safe. Other settings are kept. The settings file is left as
it is when it isn't valid JSON (the command prints what to add), or when it
already has a marketplace with that name at another address. Without a working
`claude` command, it tells you what to run inside Claude Code.

To set it up by hand, sign in once first, because the first `npx` download can
take longer than Claude Code waits:

```bash
npx -y @willowai/plugins@latest marketplace login --base-url https://acme.withwillow.ai
```

Then add the marketplace to your settings. The name has to match the `name` in
your `marketplace.json`:

```json
{
  "extraKnownMarketplaces": {
    "acme-personal": {
      "source": {
        "source": "url",
        "url": "https://acme.withwillow.ai/api/claude-marketplace/marketplace.json?client=claude-code",
        "headersHelper": "npx -y @willowai/plugins@latest marketplace token --base-url https://acme.withwillow.ai"
      },
      "autoUpdate": true
    }
  }
}
```

`marketplace token` prints the headers and never waits for you. When you're
signed out it opens the browser and exits with an error; plugins arrive on
Claude's next check. `marketplace logout` removes the sign-in.

### Claude Desktop

For Claude Desktop on your own model provider. Set the provider up in Claude
first, then run:

```bash
sudo npx -y @willowai/plugins@latest marketplace add --client claude-desktop --base-url https://acme.withwillow.ai
```

On Windows, run it without `sudo` from an administrator terminal. Without admin
rights, add `--user` (and drop `sudo`) to install it for yourself only. Add
`--available` if you want to install the plugins yourself from Claude.

It installs Willow's sign-in program, `willow-claude-marketplace`, adds the
marketplace to the configuration Claude Desktop is using
(`Claude-3p/configLibrary`), and signs you in. Quit Claude completely and open it
again; your plugins install automatically.

Only the marketplace entry is added. The rest of the file is kept, the previous
version is saved next to it as `.willow-backup`, and only your user can read that
copy. Nothing is changed when your company manages Claude's settings, because
Claude then ignores your own: the command prints the setting for IT.

|          | macOS and Linux      | Windows                      |
| -------- | -------------------- | ---------------------------- |
| Everyone | `/usr/local/willow/` | `C:\Program Files\Willow\`   |
| `--user` | `~/.willow/bin/`     | `%LOCALAPPDATA%\Willow\bin\` |

The download comes from the Willow device scanner's releases, so the scanner
doesn't need to be installed. It's installed only if the release's signature and
the file's checksum are valid. A program that's already as new or newer, such as
one the scanner installed, is left in place.

For IT, `marketplace install` installs the program without touching any Claude
settings and prints the managed settings to deploy. To remove the program:

```bash
sudo npx -y @willowai/plugins@latest marketplace uninstall   # add the same --user as install
```

## Development

```bash
npm ci
npm test            # needs Node.js 22.18 or newer
npm run type-check
npm run build
```

A version bump in `package.json` merged to `main` publishes to npm.

## Security

Report a vulnerability to support@withwillow.ai, not in a public issue.

## License

MIT
