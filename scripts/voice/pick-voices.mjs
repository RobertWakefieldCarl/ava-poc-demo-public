#!/usr/bin/env node
'use strict';

/**
 * pick-voices.mjs — choose who the demo sounds like, before spending credits on synthesis.
 *
 * A demo call has up to four speakers and every engine publishes hundreds of voices, so the
 * useful question is never "which of these 400" but "which three should I play to the
 * facilitator". `suggest` answers that from the persona in the recording; `list` is the escape
 * hatch for someone who already knows the name they want.
 *
 *   engines                                  what can speak, and what each one needs
 *   list    --provider <id>                  the catalog, optionally filtered
 *   suggest --recording <file>               a ranked shortlist per speaker in that call
 *
 * Nothing here writes to the recording: the facilitator's choice is an editorial decision, so
 * the chosen names go into `voice.tts` by hand or by the agent, never silently.
 */

import fs from 'node:fs';
import {
  PROVIDERS, PROVIDER_IDS, getProvider, requirements, resolveConfig, promptForMissing,
  credentialHelp, suggestVoices, callLanguage,
} from '../lib/tts.mjs';

const USAGE = `
Usage: node pick-voices.mjs <command> [options]

  engines                      List the speech engines and what each one needs
  list                         List an engine's voices
  suggest                      Suggest a voice per speaker, from the recording's persona

Options
  --provider <id>    ${PROVIDER_IDS.join(', ')} (default: elevenlabs,
                     or voice.tts.provider when --recording is given)
  --recording <file> The demo recording — supplies the persona, speakers and provider
  --gender <g>       Filter or bias: female, male
  --locale <tag>     Language and accent, e.g. en-GB (default: the call's language)
  --style <words>    Free text matched against what the engine publishes, e.g. "warm British"
  --limit <n>        Suggestions per speaker (default 3)
  --grep <text>      list only: substring match on the voice name
`;

function parseArgs(argv) {
  const out = { limit: 3 };
  for (let i = 3; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--provider') out.provider = argv[++i];
    else if (a === '--recording') out.recording = argv[++i];
    else if (a === '--gender') out.gender = argv[++i];
    else if (a === '--locale') out.locale = argv[++i];
    else if (a === '--style') out.style = argv[++i];
    else if (a === '--limit') out.limit = Number(argv[++i]) || 3;
    else if (a === '--grep') out.grep = argv[++i];
  }
  return out;
}

function fail(msg, code = 1) {
  console.error(`pick-voices: ${msg}`);
  process.exit(code);
}

/** Which speakers this call actually has, so nobody is asked to choose a voice nothing uses. */
function speakersIn(rec) {
  const roles = new Set();
  for (const m of rec.messages || []) {
    if (m.role === 'human') roles.add('human');
    else if (m.role === 'navigator') roles.add('navigator');
    else if (m.role === 'customer') roles.add('caller');
    else roles.add('agent');
  }
  return ['navigator', 'agent', 'caller', 'human'].filter((r) => roles.has(r));
}

/** The long-standing default for each speaker, which an author overrides under voice.persona. */
const DEFAULT_GENDER = { agent: 'female', caller: 'male', human: 'female', navigator: 'male' };

async function configFor(providerId, settings) {
  const { cfg, missing } = resolveConfig(providerId, { settings });
  if (!missing.length) return cfg;
  const { cfg: filled, stillMissing } = await promptForMissing(providerId, missing, cfg);
  if (stillMissing.length) {
    fail(`${getProvider(providerId).label} needs `
      + `${stillMissing.map((m) => m.label).join(' and ')}.\n${credentialHelp(providerId)}`, 78);
  }
  return filled;
}

function printVoice(v, indent = '  ') {
  const bits = [v.gender, v.locale, v.style].filter(Boolean).join(' · ');
  console.log(`${indent}${v.name}`);
  console.log(`${indent}  id: ${v.id}${bits ? `   ${bits}` : ''}`);
}

async function main() {
  const command = process.argv[2];
  const args = parseArgs(process.argv);

  if (!command || ['--help', '-h', 'help'].includes(command)) {
    console.log(USAGE.trim());
    process.exit(command ? 0 : 1);
  }

  if (command === 'engines') {
    for (const id of PROVIDER_IDS) {
      const p = PROVIDERS[id];
      const { secrets, options } = requirements(id);
      const { missing } = resolveConfig(id);
      console.log(`${id}${id === 'elevenlabs' ? '  (default)' : ''}`);
      console.log(`  ${p.label} — ${p.blurb}`);
      console.log(`  needs    ${[...secrets, ...options].map((x) => x.label).join(', ')}`);
      console.log(`  status   ${missing.length
        ? `missing ${missing.map((m) => m.label).join(', ')}` : 'ready'}`);
    }
    return;
  }

  const rec = args.recording
    ? JSON.parse(fs.readFileSync(args.recording, 'utf8'))
    : null;
  if (args.recording && !rec) fail(`no recording at ${args.recording}`, 66);
  const tts = rec?.voice?.tts || {};
  const providerId = args.provider || tts.provider || 'elevenlabs';

  let provider;
  try {
    provider = getProvider(providerId);
  } catch (err) {
    fail(err.message, 64);
  }

  const cfg = await configFor(providerId, tts);
  const voices = await provider.listVoices(cfg);
  if (!voices.length) fail(`${provider.label} returned no voices for this account.`, 69);

  if (command === 'list') {
    const shown = voices
      .filter((v) => !args.gender || v.gender === args.gender)
      .filter((v) => !args.grep || v.name.toLowerCase().includes(args.grep.toLowerCase()));
    console.log(`${provider.label}: ${shown.length} of ${voices.length} voices`);
    for (const v of shown) printVoice(v);
    return;
  }

  if (command !== 'suggest') fail(`unknown command "${command}"`, 64);
  if (!rec) fail('suggest needs --recording to know who is speaking', 64);

  const personas = rec.voice?.persona || {};
  const language = callLanguage(rec);
  const roles = speakersIn(rec);
  console.log(`${provider.label}: suggestions for ${roles.length} speaker`
    + `${roles.length === 1 ? '' : 's'} in this call`);

  // Each pick is removed from the pool before the next role is scored, so the shortlists cannot
  // all recommend the same voice and leave two speakers sounding identical.
  const taken = [];
  for (const role of roles) {
    const already = tts[`${role}Voice`];
    // What the recording already asks for comes first and is kept out of the alternatives, so
    // the facilitator is choosing whether to change the demo rather than re-reading its own voice.
    const current = already
      && voices.find((v) => v.name.toLowerCase() === String(already).toLowerCase()
        || v.id === already);

    const persona = {
      // A voice the author already chose is better evidence of how this speaker should sound
      // than a built-in default — offering female alternatives for an agent currently voiced by
      // a man is not offering alternatives at all. An explicit persona still wins over both.
      gender: current?.gender || DEFAULT_GENDER[role],
      locale: current?.locale || language,
      ...(personas[role] || {}),
      ...(args.gender ? { gender: args.gender } : {}),
      ...(args.locale ? { locale: args.locale } : {}),
      ...(args.style ? { style: args.style } : {}),
    };

    console.log(`\n${role}`);
    console.log(`  persona  ${[persona.gender, persona.locale, persona.style]
      .filter(Boolean).join(' · ')}${personas[role] ? '' : current ? '  (from the current voice)'
      : '  (default for this speaker)'}`);

    if (already) {
      console.log(current
        ? `  current  ${current.name}   id: ${current.id}   `
          + `${[current.gender, current.locale, current.style].filter(Boolean).join(' · ')}`
        : `  current  "${already}" — not on this account, so it would be substituted`);
    }

    const picks = suggestVoices(voices, persona, {
      limit: args.limit, taken: [...taken, current ? current.id : null],
    });
    if (!picks.length) { console.log('  no other voice matches that persona here'); continue; }
    console.log(already ? '  alternatives' : '  suggestions');
    picks.forEach((v, i) => {
      console.log(`  ${i + 1}. ${v.name}`);
      console.log(`     id: ${v.id}   ${v.why}`);
    });
    taken.push(current ? current.id : picks[0].id);
  }

  console.log(`\nSet the chosen names in the recording:  voice.tts.provider "${providerId}", `
    + `${roles.map((r) => `voice.tts.${r}Voice`).join(', ')}`);
}

main().catch((err) => fail(err.message));
