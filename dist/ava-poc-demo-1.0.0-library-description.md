# ava-poc-demo (v1.0.0) - Arena AI library card

Catalog metadata for distribution **alongside** the zip. This file is **not** included inside the archive.

> **Arena registration:** paste the contents of **`ava-poc-demo-1.0.0-skillMd.md`** (UTF-8, **no BOM**, must start with `---`) into `additionalData.skillMd`. Do **not** paste this library card (it starts with `#` and will fail validation).

| Field | Value |
|-------|-------|
| Skill id | 'ava-poc-demo' |
| Version | 1.0.0 |
| Zip artifact | 'ava-poc-demo-1.0.0.zip' |
| SHA256 | 'd2f6c57aed6b6dec3a4c6a83906629432dd4fe441df1de765316077238f07ff0' |
| Generated | 2026-12-07T19:53:24Z |
| Author | Stern (custom) |
| License | Internal redistribution; not an official Genesys release. |

## Overview

## Purpose

Turns a published Genesys Cloud Agentic Virtual Agent into a proof-of-concept demo you can send
to a customer or present in a room. The skill records a real multi-turn conversation against the
live agent, then renders that one conversation as an animated web chat sitting on a screenshot of
the customer's own website — their logo, their brand colours — and as a narrated, branded MP4 of
the same call. Because the transcript is recorded rather than written, nothing in the demo can
drift from what the agent actually does.

## When to use

- "Build a POC demo for this customer" / "I need something to show in the meeting"
- "Make a product video of this AVA" or "add a call video to the demo we already built"
- "Show the Navigator routing the caller in before the AVA answers"
- "Re-record the demo — the escalation wording changed"
- After build, test and evaluate, when the agent is published and needs a customer-facing artifact

## What you get

- `demo.html` — a self-contained animated demo with presenter controls: play, pause, speed, a
  clickable use-case rail, and a toggle revealing each tool call with its inputs and outputs
- `call-demo.mp4` — the same conversation spoken aloud, with capability chapters, action cards,
  captions and a seekable call transcript
- `transcript.md` — the full exchange including every tool call and the demo data in play
- `recording.json` — the machine record, so the demo can be re-rendered without re-recording
- `demo.zip` — everything bundled for handoff, rebuilt on every generate
- Verification screenshots from a real browser run that asserts the demo plays end to end

Optionally the demo opens with a Navigator step — the Architect bot flow that answers the
published number, classifies the caller's intent and routes them on. It renders as its own
speaker in both channels and can route a single call through more than one AVA.

## Prerequisites

- Node.js 22 or newer
- A **published** AVA (TestReady or ProductionReady) reachable through the AVA Harness MCP server
- Playwright with Chromium, for page capture, frame rendering and verification
- ffmpeg on PATH, for the voice channel
- **An ElevenLabs API key for the voice channel.** The call audio is synthesized with ElevenLabs
  text-to-speech; there is no offline fallback and the package ships no key. You supply your own
  from your ElevenLabs account and store it once in the operating system keystore with
  `node credentials.mjs set elevenlabs`. It is never written into the skill folder, a `.env`, or
  any demo output. Synthesis consumes credits on your own account; lines are cached so an edit
  only re-speaks what changed, and a dry run reports the character count before anything is spent.

Without an ElevenLabs key the skill still builds the digital channel, and says which prerequisite
was missing rather than silently dropping the video.

## Compliance notes

The skill is deliberately constrained, because a demo that overstates the product is worse than
no demo. Agent turns are recorded, never authored. Capability banners and outcome tiles may only
state what the call actually shows. A Navigator step renders only when the org genuinely has that
bot flow. The After Contact summary prose cannot be read back from the platform, so it is marked
as illustrative rather than presented as captured output. Recordings carry mock data only — never
real customer records or PII — and the result is presented as a recorded mock-up, not a deployed
integration. Only the customer's public pages are captured.

## Related skills

ava-build, ava-test, ava-evaluate, ava-critique, ava-navigator, axl-takehome

## Install

Windows: run 'install.ps1 -DestinationRoot TARGET' from the extracted zip.

Unix: set 'DESTINATION_ROOT' to TARGET, run 'install.sh' from the extracted zip.

## Dependencies

Required skills: ava-build, ava-test
Optional: ava-navigator, ava-critique, ava-evaluate, axl-takehome

## Zip contents (flat layout)

- 'after-contact.md'
- 'after-contact.mjs'
- 'app.js'
- 'branding-capture.md'
- 'build-voice-video.mjs'
- 'capture-customer-page.mjs'
- 'credentials.mjs'
- 'generate-demo.mjs'
- 'install.ps1'
- 'install.sh'
- 'MANIFEST.json'
- 'navigator.md'
- 'package-demo.mjs'
- 'plan-scenes.mjs'
- 'playwright.mjs'
- 'README.md'
- 'recording-guide.md'
- 'recording-template.json'
- 'render-call.mjs'
- 'secrets.mjs'
- 'SKILL.md'
- 'styles.css'
- 'synth-call.mjs'
- 'verify-demo.mjs'
- 'video.html'
- 'voice-tags.mjs'
- 'voice-video.md'
- 'zip-demo.mjs'

## Arena packaging rules (summary)

- All payload files at skill root; no nested folders in the zip.
- MANIFEST `files` lists basenames only.
- Shipped files must pass path-content lint (see **arena-zip** validate-arena-skill.ps1).
- Zip entries use forward slashes: 'ava-poc-demo/<file>'.

