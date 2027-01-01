# Agent instructions

## American English

All user-facing copy is American English, never British: color, behavior, favorite, center, catalog, gray, program, canceled, labeled, traveled, license, judgment, artifact, skeptical, enrollment, and -ize/-ization/-yze (customize, organization, recognize, optimize, analyze). This covers UI strings, labels, placeholders, aria-labels, alt text, error and empty-state messages, emails, notifications, API and GraphQL descriptions, docs, marketing pages, sales and client-facing material, video copy, AI prompts that generate any of these, and anything else published or sent outside the team. When you touch copy, fix any British spelling in it.

Keep a British spelling only where changing it would break or misquote something: identifiers, data keys, enum and status values, URLs, brand and proper names (Under Armour, Artefact), verbatim quotes, third-party content, and legal text.

## Plugin versions and manifests

Each plugin in `.claude-plugin/plugins/` has two sets of manifests: `.claude-plugin/plugin.json` and `.mcp.json` for Claude Code, and `plugin.json` and `mcp.json` in the plugin's root for clients that support [Agent Plugins](https://agent-plugins.org/specification). Keep them in step:

- When you bump a version, change it in both `plugin.json` files and in `.claude-plugin/marketplace.json`.
- When you change an MCP server, change it in both MCP files.

## The `daily-dev` skill's old address

`skills/daily-dev/SKILL.md` was `skills/daily.dev/SKILL.md` before it was renamed. The old file stays because existing installs and links read it. Apart from its frontmatter it is a copy: when you change one, make the same change in the other.
