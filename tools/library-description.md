---
name: ava-poc-demo
description: Records a conversation against a published AVA and renders it as a branded customer demo page and a narrated call video. Voice channel requires your own text-to-speech key — ElevenLabs, AWS, Google, Cartesia, Deepgram or Azure.
---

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
- **A text-to-speech API key for the voice channel.** The call audio is synthesized; there is no
  offline fallback and the package ships no key. Six engines are supported and you bring your own
  account for whichever you pick: **ElevenLabs** (default), **AWS Polly generative**,
  **Google Cloud TTS Chirp 3 HD**, **Cartesia Sonic**, **Deepgram Aura** and
  **Microsoft Azure Speech**. AWS and Azure also need a region. Keys are stored once in the
  operating system keystore with `node credentials.mjs set <name>`, and the skill asks for a
  missing one rather than failing silently. A key is never written into the skill folder, a
  `.env`, a command line, or any demo output. Synthesis consumes credits on your own account;
  lines are cached so an edit only re-speaks what changed, and a dry run reports the character
  count before anything is spent.

Voices are chosen rather than defaulted: `pick-voices.mjs suggest` ranks the engine's catalog
against the persona of each speaker in the call, so the facilitator picks the agent, caller,
Navigator and live-agent voices deliberately.

Without a speech-engine key the skill still builds the digital channel, and says which
prerequisite was missing rather than silently dropping the video.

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
