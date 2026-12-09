# AVA POC Demo

Turns a published Genesys Cloud Agentic Virtual Agent into a **shareable proof-of-concept demo**
you can send to a customer or present in a room — without hand-writing a single line of the
conversation.

The skill records a real multi-turn conversation against the live AVA through the AVA Harness,
then renders that one conversation two ways:

| Channel | What you get |
|---------|--------------|
| **Digital** | A self-contained web page that replays the conversation as an animated chat widget sitting on a screenshot of **the customer's own website**, carrying **their logo and brand colors** |
| **Voice** | A branded MP4 of the same conversation spoken aloud, with capability chapters, action cards, a live caption track and a seekable call transcript |
| **Both** | Both channels behind a switcher in one page — the default |

Both channels come from the **same** recording, so they tell an identical story and the voice
channel costs no extra conversation with the agent.

## Why it exists

A spec document does not survive contact with a customer meeting. This produces the artifact that
does: a page that looks like the customer's own site, running their own branding, replaying an
exchange the agent can actually reproduce live. Because the transcript is recorded rather than
authored, nothing in it can drift from what the AVA really does.

## What it produces

Everything lands in the AXL session folder for the AVA, beside the session's other
customer-facing artifacts:

| Artifact | Purpose |
|----------|---------|
| `demo.html` | The deliverable — animated, self-contained, presenter controls built in |
| `transcript.md` | Full transcript including every tool call and the demo data in play |
| `recording.json` | Machine record of the conversation — re-render any time without re-recording |
| `call-demo.mp4`, `call-poster.png` | Voice channel: the rendered call video and its poster frame |
| `page.jpg`, `logo.*`, `brand.json` | The captured customer page, logo and sampled brand colors |
| `demo.zip` | Handoff bundle of all of the above, rebuilt on every generate |

## How it works

1. **Capture** the customer's public web page — dismisses cookie banners, removes the site's own
   chat launcher so the demo never shows two assistants, scrolls to trigger lazy images, and
   samples the brand color from the rendered header.
2. **Plan** one continuous conversation across the chosen use cases, confirmed with the
   facilitator before any credits are spent.
3. **Record** it live against the published AVA. Agent turns are captured verbatim — if a reply is
   poor that is a finding to fix in the agent, never something to rewrite in the transcript.
4. **Render** the chat replay and, for the voice channel, synthesize the speech, infer the
   editorial scene plan, and encode the video.
5. **Verify** by driving the finished page in a real browser and asserting that it plays end to
   end, the images decoded, the video loads and no chapters were lost.

Optionally the demo can open with a **Navigator** step — the Architect bot flow that answers the
published number, classifies the caller's intent and routes them to the right assistant. It
renders as its own speaker, in its own voice, in both channels, and can route the same call
through more than one AVA.

## Requirements

**A text-to-speech API key is required for the voice channel.** The spoken call audio is
synthesized; there is no offline fallback and the package bundles no key. Without one, the skill
still builds the digital channel and will tell you the voice channel was dropped for a missing
prerequisite rather than silently skipping it.

Six engines are supported, and you bring your own account for whichever you choose:

| `voice.tts.provider` | Engine | Credential |
|---|---|---|
| `elevenlabs` *(default)* | ElevenLabs | API key |
| `aws` | Amazon Polly, generative engine | Access key ID, secret access key, region |
| `google` | Google Cloud TTS, Chirp 3 HD | API key with the Text-to-Speech API enabled |
| `cartesia` | Cartesia Sonic | API key |
| `deepgram` | Deepgram Aura | API key |
| `azure` | Microsoft Azure Speech, DragonHD | Resource key and region |

Store the key once in the operating system's keystore — DPAPI on Windows, Keychain on macOS,
libsecret on Linux:

```bash
node pick-voices.mjs engines        # what is supported, and what is configured here
node credentials.mjs set elevenlabs
node credentials.mjs status
```

The key is read from the keystore at render time. It is never written into the skill folder, a
`.env` file, a command line, or any demo output, and `status` reports it as a fingerprint rather
than a usable value. When a key is missing the skill asks for it at the terminal and stores it,
or prints the exact command when nothing is attached to ask at.

Synthesis consumes credits on your own account; a typical three-minute demo call is a few
thousand characters, lines are cached individually so re-running after an edit only re-speaks
what changed, and `--dry-run` reports the character count before anything is spent.

Choosing the voices is a conversation, not a default: `pick-voices.mjs suggest` ranks the chosen
engine's catalog against the persona for each speaker in the call and shows what the recording
already asks for, so the facilitator picks deliberately.

Everything else:

| Requirement | Needed for |
|-------------|------------|
| Node.js 22 or newer | Everything |
| AVA Harness MCP server | Recording the conversation against the live AVA |
| A **published** AVA (TestReady or ProductionReady) | Recording — an unpublished agent cannot be driven |
| Playwright with Chromium | Capturing the customer page, rendering video frames, verification |
| ffmpeg on PATH | Encoding the call video |
| A speech-engine API key | **Voice channel only — see above** |

Behind a TLS-intercepting corporate proxy, set `NODE_OPTIONS=--use-system-ca`.

## Scope and honesty rules

The skill is deliberately constrained, because a demo that overstates the product is worse than no
demo:

- Agent turns are recorded, never written.
- Capability banners and outcome tiles may only state what the call actually shows.
- A Navigator step is only rendered when the org genuinely has that bot flow.
- The After Contact summary prose cannot be read back from the platform, so it is authored and the
  page labels it as illustrative — authored text is never presented as captured output.
- Recordings carry mock data only, never real customer records or PII.
- The result is presented as a recorded mock-up, not a deployed integration.

## Installation

Extract the package and run the installer for your platform, pointing it at the skill folder your
IDE reads:

```powershell
powershell -File install.ps1 -DestinationRoot <your-skills-folder>/ava-poc-demo
```

```bash
DESTINATION_ROOT=<your-skills-folder>/ava-poc-demo ./install.sh
```

Then store a speech-engine key as shown above if you want the voice channel, and start a session
in your IDE with "build a POC demo for <customer>".
