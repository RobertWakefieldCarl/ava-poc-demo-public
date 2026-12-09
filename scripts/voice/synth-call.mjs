#!/usr/bin/env node
'use strict';

/**
 * synth-call.mjs — turn the Cicero transcript in recording.json into call audio.
 *
 * The recorded-call pipeline derives timing from ASR and VAD. Here we are generating the speech
 * ourselves, so we know every line's exact duration and the timeline is simply the lines laid end
 * to end with deliberate gaps. That means no diarization, no silence tightening, and an identity
 * time map — fwd() in the render engine stays a no-op and the rest of the engine is unchanged.
 *
 * Which engine speaks it is a choice — ElevenLabs, AWS, Google, Cartesia, Deepgram or Azure —
 * and lib/tts.mjs hides the differences. Audio is requested as raw PCM wherever an engine offers
 * it so the pipeline runs in Node alone; the ones that only emit a container are decoded with
 * ffmpeg, which the render step needs anyway.
 *
 * Outputs into <voice-build>/:
 *   call-mix.wav   24 kHz mono, the audio bed for the video
 *   data.js        window.DATA = { segs, map, env, callDur } for the render engine
 *   lines/*.pcm    per-line cache keyed by engine+text+voice+model, so re-runs cost nothing
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { stripVoiceTags } from '../lib/voice-tags.mjs';
import {
  getProvider, PROVIDER_IDS, resolveConfig, promptForMissing, credentialHelp,
  suggestVoices, toPcm, callLanguage, DEFAULT_SAMPLE_RATE,
} from '../lib/tts.mjs';

const SAMPLE_RATE = DEFAULT_SAMPLE_RATE;
const FPS = 30;

/** Gaps between turns, in seconds. Speaker changes need more air than a continuation. */
const GAP_TURNAROUND = 0.45;
const GAP_SAME_SPEAKER = 0.3;
/** Extra pause before an agent turn that ran tools, so its action card has room to land. */
const GAP_THINKING = 1.1;
/** Extra pause while a transfer connects and a person picks up. */
const GAP_HANDOVER = 1.6;

const USAGE = `
Usage: node synth-call.mjs --recording <recording.json> [options]

  --recording <file>   The demo recording to speak (required)
  --out-dir <dir>      Build folder (default: <recording dir>/voice-build)
  --provider <id>      Speech engine: ${PROVIDER_IDS.join(', ')} (default: elevenlabs)
  --agent-voice <v>    Voice name or id for the AVA
  --caller-voice <v>   Voice name or id for the caller
  --human-voice <v>    Voice for a person who takes over after a hand-off
  --navigator-voice <v> Voice for the routing bot flow that answers before the AVA
  --model <id>         Engine model, where the engine has one
  --no-cache           Re-synthesize every line even if it is cached
  --dry-run            Report what would be synthesized and the cost, then stop

The engine's API key is read from the OS keystore or its environment variable, and asked for
once at the terminal when neither has it. See: node credentials.mjs status
`;

function parseArgs(argv) {
  const out = { model: null, cache: true, dryRun: false };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--recording') out.recording = argv[++i];
    else if (a === '--out-dir') out.outDir = argv[++i];
    else if (a === '--provider') out.provider = argv[++i];
    else if (a === '--agent-voice') out.agentVoice = argv[++i];
    else if (a === '--caller-voice') out.callerVoice = argv[++i];
    else if (a === '--human-voice') out.humanVoice = argv[++i];
    else if (a === '--navigator-voice') out.navigatorVoice = argv[++i];
    else if (a === '--model') out.model = argv[++i];
    else if (a === '--no-cache') out.cache = false;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

function fail(msg, code = 1) {
  console.error(`synth-call: ${msg}`);
  process.exit(code);
}

// -------------------------------------------------------------- voice lookup

function findVoice(list, wanted) {
  const w = String(wanted).toLowerCase().trim();
  return (
    list.find((v) => v.id.toLowerCase() === w) ||
    list.find((v) => v.name.toLowerCase() === w) ||
    list.find((v) => v.name.toLowerCase().includes(w))
  );
}

/**
 * Turn whatever the author wrote — a voice id, a name from the provider's console, or nothing at
 * all — into a voice on this account.
 *
 * The catalog is fetched once and reused, because listing voices is a network call on every
 * engine and most demos have four speakers at most. A name that matches nothing is only fatal
 * when the author asked for it by name: a default that this particular account happens not to
 * carry should not stop a render, but it must be reported, because the voice is part of the
 * deliverable and a silent substitution is one nobody reviews.
 */
async function resolveVoice(provider, getCfg, wanted, role, cache, { explicit, persona, taken }) {
  // A voice nobody named still has to be remembered, or a persona-chosen cast is re-picked from
  // the network on every render — and could drift as the engine's catalog changes under a demo
  // that is supposed to sound the same tomorrow. Role keys are prefixed so they cannot collide
  // with a voice name, and carry the name because there is no name to recover them from.
  const key = wanted || `#${role}`;
  const seen = cache.known[key];
  if (seen) return typeof seen === 'string' ? { id: seen, name: wanted } : seen;

  if (!cache.list) cache.list = await provider.listVoices(await getCfg());

  let hit = wanted ? findVoice(cache.list, wanted) : null;

  if (!hit && explicit) {
    const names = cache.list.slice(0, 40).map((v) => v.name).join(', ');
    fail(`no ${provider.label} voice matching "${wanted}" for the ${role}.\n`
      + `  Available: ${names || '(none)'}${cache.list.length > 40 ? ', …' : ''}\n`
      + '  List them all: node pick-voices.mjs list --provider <id>');
  }
  if (!hit) {
    // Fall back to the best match for the persona rather than the first voice in the catalog,
    // so an unconfigured demo still sounds deliberate.
    [hit] = suggestVoices(cache.list, persona, { limit: 1, taken });
    if (!hit) fail(`${provider.label} exposes no voice usable for the ${role}.`);
    console.log(
      `  note: ${wanted ? `no voice named "${wanted}" here — ` : ''}using "${hit.name}" for the`
      + ` ${role} (${hit.why}). Set voice.tts.${role}Voice to choose deliberately.`
    );
  }

  // Keep the long-standing shape for a named voice so an existing voices.json still reads back.
  cache.known[key] = wanted ? hit.id : { id: hit.id, name: hit.name };
  return { id: hit.id, name: hit.name };
}

// ----------------------------------------------------------------- PCM utils

const silence = (seconds) => Buffer.alloc(Math.round(seconds * SAMPLE_RATE) * 2);

function wavFromPcm(pcm) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Peak-normalize to 0.9 so every demo lands at a predictable loudness. */
function normalize(pcm) {
  let peak = 0;
  for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
  if (!peak) return pcm;
  const gain = Math.min(4, (0.9 * 32767) / peak);
  if (gain <= 1.01) return pcm;
  for (let i = 0; i < pcm.length; i += 2) {
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm.readInt16LE(i) * gain))), i);
  }
  return pcm;
}

/**
 * Per-channel RMS at FPS, normalized to the 99th percentile. The waveform bars read this, so a
 * flat-but-nonzero floor during the other speaker's turn would look like both avatars talking.
 */
function envelopes(pcm, segs) {
  const frames = Math.ceil(pcm.length / 2 / (SAMPLE_RATE / FPS));
  const per = SAMPLE_RATE / FPS;
  const raw = new Float64Array(frames);
  for (let f = 0; f < frames; f += 1) {
    let sum = 0;
    let n = 0;
    for (let s = Math.floor(f * per); s < Math.floor((f + 1) * per) && s * 2 + 1 < pcm.length; s += 1) {
      const v = pcm.readInt16LE(s * 2) / 32768;
      sum += v * v;
      n += 1;
    }
    raw[f] = n ? Math.sqrt(sum / n) : 0;
  }

  const sorted = [...raw].filter((v) => v > 0).sort((a, b) => a - b);
  const p99 = sorted.length ? sorted[Math.floor(sorted.length * 0.99)] : 1;
  const norm = Array.from(raw, (v) => Math.min(1, v / (p99 || 1)));

  // Route each frame to the channel that owns it; silence belongs to neither.
  const L = new Array(frames).fill(0);
  const R = new Array(frames).fill(0);
  for (const seg of segs) {
    const target = seg.ch === 'R' ? R : L;
    for (let f = Math.floor(seg.start * FPS); f < Math.min(frames, Math.ceil(seg.end * FPS)); f += 1) {
      target[f] = norm[f];
    }
  }
  return { L, R };
}

// ------------------------------------------------------------------- the job

/**
 * Flatten the recording into the lines to speak, in order.
 *
 * `speechText` lets a message be spoken differently from how it is shown — an AVA authored for
 * expressive TTS emits markup like "[warmly] Hi there", which the voice engine acts on but which
 * must never reach a caption or a chat bubble. The spoken form drives synthesis and the cache key;
 * the shown form is what every later stage reads back out of data.js.
 *
 * Authors do not always split the two fields, because the tags are simply what the AVA returned.
 * So the shown form is stripped rather than trusted: tags in `text` with no `speechText` are
 * still spoken, and still never displayed.
 */
function linesFrom(rec) {
  const navName = (rec.navigator && rec.navigator.name) || 'Navigator';
  return (rec.messages || [])
    .map((m) => ({
      // `who` picks the voice; `ch` only decides which side of the call it is panned to. Everything
      // the caller hears from the business — the routing flow that answered, the AVA, and a person
      // who takes over — shares the agent's side of the call but speaks in its own voice.
      who: ['human', 'navigator', 'agent'].includes(m.role) ? m.role : 'caller',
      ch: ['human', 'navigator', 'agent'].includes(m.role) ? 'R' : 'L',
      // On an agent line this names which AVA spoke, for a call routed through more than one.
      speaker: m.role === 'human' ? String(m.speaker || 'Live agent')
        : m.role === 'navigator' ? String(m.speaker || navName)
          : m.role === 'agent' && m.speaker ? String(m.speaker) : null,
      text: String(m.speechText || m.text || '').trim(),
      display: stripVoiceTags(m.text || m.speechText || ''),
      hasActions: Array.isArray(m.actions) && m.actions.length > 0,
      useCaseId: m.useCaseId || null,
    }))
    .filter((l) => l.text);
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help || !args.recording) {
    console.log(USAGE.trim());
    process.exit(args.recording ? 0 : 1);
  }
  if (!fs.existsSync(args.recording)) fail(`no recording at ${args.recording}`, 66);

  const rec = JSON.parse(fs.readFileSync(args.recording, 'utf8'));
  const tts = (rec.voice && rec.voice.tts) || {};
  const outDir = args.outDir || path.join(path.dirname(path.resolve(args.recording)), 'voice-build');
  const lineDir = path.join(outDir, 'lines');
  fs.mkdirSync(lineDir, { recursive: true });

  const providerId = args.provider || tts.provider || 'elevenlabs';
  let provider;
  try {
    provider = getProvider(providerId);
  } catch (err) {
    fail(err.message, 64);
  }
  // Voice names and model ids belong to the engine that wrote them. When --provider points
  // somewhere else, the recording's are for a different catalog entirely — carrying them over
  // would fail as "no voice named Brian" on an engine that was never asked for Brian.
  const recProvider = tts.provider || 'elevenlabs';
  const sameEngine = providerId === recProvider;
  const fromRec = sameEngine ? tts : {};
  if (!sameEngine && (tts.agentVoice || tts.model)) {
    console.log(`  note: the recording is configured for ${recProvider}; its voice and model`
      + ` settings are ignored on ${providerId}.`);
  }

  const model = args.model || fromRec.model || provider.defaultModel;

  // The old named defaults only ever existed on ElevenLabs. On any other engine a name like
  // "Rachel" matches nothing, so leaving the want blank lets the persona pick instead of
  // reporting a missing voice that was never asked for.
  const legacy = providerId === 'elevenlabs';
  const wantAgent = args.agentVoice || fromRec.agentVoice || (legacy ? 'Rachel' : null);
  const wantCaller = args.callerVoice || fromRec.callerVoice || (legacy ? 'Adam' : null);
  const wantHuman = args.humanVoice || fromRec.humanVoice || (legacy ? 'Charlotte' : null);
  const wantNavigator = args.navigatorVoice || fromRec.navigatorVoice || (legacy ? 'Daniel' : null);

  /**
   * How each speaker should sound, for choosing a voice when the author has not named one.
   * The genders are the long-standing defaults; an author overrides any of it per role under
   * `voice.persona`, which is also what the suggester reads.
   */
  const personas = rec.voice?.persona || {};
  const personaFor = (role, fallbackGender) => ({
    gender: fallbackGender, locale: callLanguage(rec), ...(personas[role] || {}),
  });

  const lines = linesFrom(rec);
  if (!lines.length) fail('the recording has no messages to speak', 66);

  const chars = lines.reduce((n, l) => n + l.text.length, 0);
  if (args.dryRun) {
    const named = (w) => (w ? `"${w}"` : 'chosen from the persona');
    console.log(`synth-call: ${lines.length} lines, ${chars} characters · ${provider.label}`);
    const human = lines.some((l) => l.who === 'human') ? ` · live agent ${named(wantHuman)}` : '';
    const nav = lines.some((l) => l.who === 'navigator') ? ` · navigator ${named(wantNavigator)}` : '';
    console.log(`  voices  agent ${named(wantAgent)} · caller ${named(wantCaller)}${human}${nav}`
      + `${model ? ` · model ${model}` : ''}`);
    const { missing } = resolveConfig(providerId, { settings: tts });
    if (missing.length) {
      console.log(`  missing ${missing.map((m) => m.label).join(', ')}`
        + ' — asked for at a terminal, otherwise store it with credentials.mjs set');
    }
    console.log('  Cached lines are free; only changed text is re-synthesized.');
    return;
  }

  /**
   * Credentials are only demanded at the moment the engine is actually needed: a re-run where
   * every line is cached and the voice ids are already known costs nothing and asks for nothing.
   * When something is missing we ask for it at the terminal and keep it in the OS keystore, and
   * when there is no terminal to ask at we print the exact commands instead of hanging.
   */
  let config = null;
  const getCfg = async () => {
    if (config) return config;
    const { cfg, missing } = resolveConfig(providerId, { settings: tts });
    let resolved = cfg;
    let stillMissing = missing;
    if (missing.length) {
      ({ cfg: resolved, stillMissing } = await promptForMissing(providerId, missing, cfg));
    }
    if (stillMissing.length) {
      fail(
        `${provider.label} needs ${stillMissing.map((m) => m.label).join(' and ')}, and this run `
        + 'has new speech to synthesize.\n'
        + `${credentialHelp(providerId)}\n`
        + '  Then run this again. Already-synthesized lines stay cached.',
        78
      );
    }
    config = resolved;
    return config;
  };

  // Voice ids are cached per engine: the same name means different things on different engines,
  // and a stale id from another one would be sent to an API that has never heard of it. Demos
  // built before this skill had more than one engine wrote the unsuffixed file, and that map is
  // what lets a fully cached re-render finish without a key or a network call at all.
  const voicesFile = path.join(outDir, `voices-${providerId}.json`);
  const legacyVoicesFile = path.join(outDir, 'voices.json');
  const readVoiceIds = () => {
    for (const f of [voicesFile, ...(legacy ? [legacyVoicesFile] : [])]) {
      if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
    }
    return {};
  };
  const cache = { known: readVoiceIds() };
  const pick = (role, wanted, explicit, fallbackGender, taken) => resolveVoice(
    provider, getCfg, wanted, role, cache,
    { explicit, persona: personaFor(role, fallbackGender), taken }
  );

  const agent = await pick('agent', wantAgent, !!(args.agentVoice || fromRec.agentVoice), 'female');
  const caller = await pick('caller', wantCaller, !!(args.callerVoice || fromRec.callerVoice), 'male',
    agent.id);
  // Only resolved when somebody actually takes over, so a contained call costs no extra lookup.
  const human = lines.some((l) => l.who === 'human')
    ? await pick('human', wantHuman, !!(args.humanVoice || fromRec.humanVoice), 'female',
      [agent.id, caller.id])
    : null;
  // The routing flow is a different system from the AVA, so it gets a different voice — hearing
  // one voice throughout would hide the hand-over the Navigator step exists to show.
  const navigatorVoice = lines.some((l) => l.who === 'navigator')
    ? await pick('navigator', wantNavigator, !!(args.navigatorVoice || fromRec.navigatorVoice), 'male',
      [agent.id, caller.id, human && human.id])
    : null;
  fs.writeFileSync(voicesFile, `${JSON.stringify(cache.known, null, 2)}\n`);
  console.log(`synth-call: ${provider.label} · agent "${agent.name}" · caller "${caller.name}"`
    + `${human ? ` · live agent "${human.name}"` : ''}`
    + `${navigatorVoice ? ` · navigator "${navigatorVoice.name}"` : ''}${model ? ` · ${model}` : ''}`);

  const parts = [];
  const segs = [];
  let cursor = 0;
  let spoken = 0;
  let reused = 0;

  for (const [i, line] of lines.entries()) {
    const voice = line.who === 'human' ? human
      : line.who === 'navigator' ? navigatorVoice
        : line.who === 'agent' ? agent : caller;
    const settings = line.who === 'human' ? fromRec.humanSettings
      : line.who === 'navigator' ? fromRec.navigatorSettings
        : line.who === 'agent' ? fromRec.agentSettings : fromRec.callerSettings;
    // ElevenLabs keeps the original key shape so every demo cached before this skill grew other
    // engines still reads back; anything else is namespaced by engine. Voice ids do not collide
    // across engines, but a cache that silently re-bills an existing demo would.
    const key = crypto
      .createHash('sha1')
      .update(JSON.stringify(providerId === 'elevenlabs'
        ? [line.text, voice.id, model, settings || null]
        : [providerId, line.text, voice.id, model, settings || null]))
      .digest('hex')
      .slice(0, 16);
    const cached = path.join(lineDir, `${key}.pcm`);

    let pcm;
    if (args.cache && fs.existsSync(cached)) {
      pcm = fs.readFileSync(cached);
      reused += 1;
    } else {
      const audio = await provider.speak(await getCfg(), {
        text: line.text, voiceId: voice.id, model, settings, sampleRate: SAMPLE_RATE,
      });
      pcm = toPcm(audio, SAMPLE_RATE);
      fs.writeFileSync(cached, pcm);
      spoken += 1;
    }

    const prev = lines[i - 1];
    if (prev) {
      // Keyed on the speaker, not the channel: the AVA handing over to a person is a change of
      // speaker even though both sit on the agent's side of the call.
      let gap = prev.who === line.who ? GAP_SAME_SPEAKER : GAP_TURNAROUND;
      if (line.who !== 'caller' && line.hasActions) gap += GAP_THINKING;
      // A straight turnaround makes a transfer sound like a cut. Any move between two systems or
      // people on the business's side is a connection being made, so it gets the extra pause:
      // Navigator → AVA as much as AVA → person.
      if (line.who !== 'caller' && prev.who !== 'caller' && prev.who !== line.who) gap += GAP_HANDOVER;
      parts.push(silence(gap));
      cursor += gap;
    }

    const dur = pcm.length / 2 / SAMPLE_RATE;
    segs.push({
      ch: line.ch,
      who: line.who,
      ...(line.speaker ? { speaker: line.speaker } : {}),
      start: +cursor.toFixed(3),
      end: +(cursor + dur).toFixed(3),
      text: line.display,
      useCaseId: line.useCaseId,
    });
    parts.push(pcm);
    cursor += dur;

    process.stdout.write(`\r  line ${i + 1}/${lines.length}  ${cursor.toFixed(1)}s`);
  }
  process.stdout.write('\n');

  const pcm = normalize(Buffer.concat(parts));
  const callDur = +(pcm.length / 2 / SAMPLE_RATE).toFixed(3);

  fs.writeFileSync(path.join(outDir, 'call-mix.wav'), wavFromPcm(pcm));
  fs.writeFileSync(
    path.join(outDir, 'data.js'),
    // The time map is identity: synthesized audio has no silence to tighten, so fwd() is a no-op
    // and scene times can be written directly in call seconds.
    `window.DATA=${JSON.stringify(
      { segs, map: [[0, 0, callDur]], env: envelopes(pcm, segs), callDur },
      null,
      0
    )};\n`
  );

  console.log(`  call-mix.wav  ${callDur.toFixed(1)}s · ${segs.length} segments`);
  console.log(`  synthesized   ${spoken} lines${reused ? `, reused ${reused} from cache` : ''}`);
  console.log(`  data.js       ${path.join(outDir, 'data.js')}`);
}

main().catch((err) => fail(err.message));
