# Speech engines

The call video is spoken by one of six engines. Which one makes no difference to the rest of the
pipeline — everything downstream reads 24 kHz mono PCM and a list of segment times — so the
choice is about procurement, accent coverage and how the voices sound, not about capability.

| `voice.tts.provider` | Engine | Credential names | Notes |
|---|---|---|---|
| `elevenlabs` *(default)* | ElevenLabs | `elevenlabs` | Most expressive. The only one that acts on the inline delivery tags an AVA may emit. |
| `aws` | Amazon Polly, generative engine | `aws-access-key-id`, `aws-secret-access-key` | Also needs a region. Signed with SigV4; no AWS SDK is installed. |
| `google` | Google Cloud TTS, Chirp 3 HD | `google-tts` | A plain API key with the Text-to-Speech API enabled. Only Chirp voices are offered. |
| `cartesia` | Cartesia Sonic | `cartesia` | Raw PCM straight out, so no ffmpeg decode step. |
| `deepgram` | Deepgram Aura | `deepgram` | The voice *is* the model, so there is no separate model to set. |
| `azure` | Microsoft Azure Speech | `azure-speech` | Also needs a region. DragonHD voices are the generative tier. |

Compare what is available and already configured on this machine:

```bash
node scripts/voice/pick-voices.mjs engines
```

## 1. Credentials

Keys live in the operating system's keystore — DPAPI on Windows, Keychain on macOS, libsecret on
Linux — and never in the skill folder, a `.env`, a recording or a command line:

```bash
node scripts/credentials.mjs set <name>      # names and status: credentials.mjs status
```

Each engine also honours an environment variable, which wins over the keystore so CI and one-off
runs keep working: `ELEVENLABS_API_KEY`, `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` (and
`AWS_SESSION_TOKEN` for temporary credentials), `GOOGLE_TTS_API_KEY`, `CARTESIA_API_KEY`,
`DEEPGRAM_API_KEY`, `AZURE_SPEECH_KEY`.

**If a key is missing**, the scripts ask for it at the terminal and store it, so the question is
asked once per machine. With no terminal attached — which is the normal case when an agent is
driving — they print the exact command instead of hanging on a prompt nobody can answer. In that
situation, ask the facilitator for the key and run `credentials.mjs set` yourself.

Credentials are only demanded when the engine is actually needed. A re-render where every line is
already cached finishes with no key and no network call at all.

### Regions

AWS and Azure need a region as well as a key. It is not a secret, so it is not in the keystore.
Resolution order, first hit wins:

1. `voice.tts.region` in the recording — use this when the demo is tied to a particular region
2. `AWS_REGION` or `AZURE_SPEECH_REGION` in the environment
3. For AWS only, a default of `us-east-1`

## 2. Choosing voices

A call has up to four speakers — the AVA, the caller, the Navigator and a person who takes over —
and every engine publishes hundreds of voices, so the skill proposes rather than enumerates:

```bash
node scripts/voice/pick-voices.mjs suggest --recording <recording.json>
node scripts/voice/pick-voices.mjs list --provider google --gender female --grep chirp3
```

`suggest` only covers the speakers the call actually has, shows the voice the recording already
asks for, and keeps each pick out of the next speaker's shortlist so two speakers never end up
sharing a voice.

Ranking is a score, not a filter, because what each engine publishes about its voices varies
enormously. Gender is the hard constraint; an accent mismatch is penalised; a voice the engine
describes as conversational is preferred, since this is always a phone call.

### Persona

When you want better suggestions rather than a named voice, describe the speaker instead:

```json
"voice": {
  "persona": {
    "agent":  { "gender": "female", "locale": "british", "style": "calm, reassuring" },
    "caller": { "gender": "male", "style": "frustrated" }
  }
}
```

`style` is free text matched against whatever the engine publishes, so it nudges the ranking
rather than guaranteeing anything. Where no persona is given, the defaults are a female agent, a
male caller, a female live agent and a male Navigator — and when the recording already names a
voice, alternatives are matched to *that* voice's gender and accent rather than the default, so
"alternatives" are genuinely alternatives.

## 3. Writing the choice down

Nothing here edits the recording: the voice is an editorial decision, so it is written
deliberately.

```json
"voice": {
  "tts": {
    "provider": "elevenlabs",
    "agentVoice": "Brian",
    "callerVoice": "Jessica",
    "navigatorVoice": "Daniel",
    "humanVoice": "Charlotte"
  }
}
```

A voice may be given as a name or as the engine's own id. A name that matches nothing is fatal
only when you asked for it by name; an unset voice falls back to the best persona match and says
loudly which voice it used, because a silent substitution is one nobody reviews.

## 4. Switching engines on an existing demo

Set `voice.tts.provider`, clear the per-role voices unless you know the names exist on the new
engine, and re-run. Synthesized lines are cached per engine, so moving to a new engine re-speaks
every line and moving back costs nothing. Run `--dry-run` first to see the character count.

Timings change with the engine — a different voice takes a different time to say the same
sentence — so the scene plan shifts with it. Hand-tuned edits in `scenes.json` survive (the
planner will not overwrite them without `--force`), but check the contact sheet before committing
to a full render.
