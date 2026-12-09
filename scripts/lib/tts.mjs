'use strict';

/**
 * tts.mjs — the speech engines this skill can speak a demo call with.
 *
 * Every provider is reduced to the same three questions, so the rest of the pipeline never has
 * to know which one is in use:
 *
 *   what does it need to authenticate   -> `secrets` and `options`
 *   what can it sound like              -> `listVoices(cfg)`
 *   say this line                       -> `speak(cfg, line)` returning mono 16-bit PCM
 *
 * PCM at the pipeline's sample rate is the contract because the timeline is built by measuring
 * sample counts. Providers that cannot emit raw PCM return a container instead and declare it;
 * `toPcm` decodes those with ffmpeg, which the render step already requires.
 */

import { execFileSync } from 'node:child_process';
import { signRequest } from './sigv4.mjs';
import { resolveSecret, setSecret, readSecretLine, backendName } from './secrets.mjs';

/** Mono 16-bit little-endian, at the rate the caller asks for. */
export const DEFAULT_SAMPLE_RATE = 24000;

// ------------------------------------------------------------------- helpers

async function http(url, init = {}, what = 'request') {
  let res;
  try {
    res = await fetch(url, init);
  } catch (err) {
    // `fetch failed` on its own tells a reader nothing. The overwhelmingly common cause on a
    // corporate machine is a TLS-intercepting proxy whose root certificate Node does not trust.
    const cause = err.cause?.message || err.message;
    throw new Error(
      `${what} to ${new URL(url).host} failed: ${cause}\n`
      + '  Behind a TLS-intercepting proxy, run with NODE_OPTIONS=--use-system-ca.'
    );
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(`${res.status} ${res.statusText}${body ? ` — ${body.slice(0, 300)}` : ''}`);
    err.status = res.status;
    err.what = what;
    throw err;
  }
  return res;
}

const buf = async (res) => Buffer.from(await res.arrayBuffer());

/** A WAV body is PCM with 44 bytes of preamble; the engines that send one are otherwise raw. */
function stripWavHeader(data) {
  if (data.length > 44 && data.subarray(0, 4).toString('ascii') === 'RIFF') {
    // The data chunk is not always at offset 36 — walk the chunk list rather than assuming.
    let at = 12;
    while (at + 8 <= data.length) {
      const id = data.subarray(at, at + 4).toString('ascii');
      const size = data.readUInt32LE(at + 4);
      if (id === 'data') return data.subarray(at + 8, Math.min(data.length, at + 8 + size));
      at += 8 + size + (size % 2);
    }
  }
  return data;
}

/**
 * Decode whatever a provider returned into the pipeline's PCM. `raw` and `wav` need no process;
 * anything else goes through ffmpeg, which is already a prerequisite for encoding the video.
 */
export function toPcm({ data, container }, sampleRate = DEFAULT_SAMPLE_RATE) {
  if (container === 'raw') return data;
  if (container === 'wav') return stripWavHeader(data);
  try {
    return execFileSync(
      'ffmpeg',
      ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0',
        '-f', 's16le', '-acodec', 'pcm_s16le', '-ac', '1', '-ar', String(sampleRate), 'pipe:1'],
      { input: data, maxBuffer: 1 << 28 }
    );
  } catch (err) {
    throw new Error(
      `this engine returned ${container} audio and ffmpeg is not available to decode it. `
      + `Install ffmpeg. (${String(err.message).split('\n')[0]})`
    );
  }
}

const xml = (s) => String(s).replace(/[<>&'"]/g, (c) =>
  ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));

/** Normalize whatever a catalog calls gender down to the two values the suggester scores on. */
function gender(raw) {
  const s = String(raw || '').toLowerCase();
  if (/female|feminine|woman|^f$/.test(s)) return 'female';
  if (/male|masculine|man|^m$/.test(s)) return 'male';
  return null;
}

// ----------------------------------------------------------------- providers

const elevenlabs = {
  label: 'ElevenLabs',
  blurb: 'Expressive, widely used for demos. Supports inline delivery tags.',
  secrets: [{ name: 'elevenlabs', env: 'ELEVENLABS_API_KEY', label: 'ElevenLabs API key' }],
  options: [],
  defaultModel: 'eleven_v4_turbo',

  async listVoices(cfg) {
    const res = await http('https://api.elevenlabs.io/v1/voices',
      { headers: { 'xi-api-key': cfg.elevenlabs } }, 'voice list');
    return ((await res.json()).voices || []).map((v) => ({
      id: v.voice_id,
      // Accounts label voices "Adam - Dominant, Firm"; the short name is what the UI shows.
      name: String(v.name).split(/\s+[-–—]\s+/)[0].trim(),
      fullName: v.name,
      gender: gender(v.labels?.gender),
      style: [v.labels?.use_case, v.labels?.description, v.labels?.accent].filter(Boolean).join(', '),
      locale: v.labels?.accent || null,
    }));
  },

  async speak(cfg, { text, voiceId, model, settings, sampleRate }) {
    const body = JSON.stringify({
      text,
      model_id: model,
      voice_settings: {
        stability: 0.45, similarity_boost: 0.75, style: 0.2, use_speaker_boost: true, ...settings,
      },
    });
    const headers = { 'xi-api-key': cfg.elevenlabs, 'Content-Type': 'application/json' };
    const url = `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`;
    try {
      const res = await http(`${url}?output_format=pcm_${sampleRate}`,
        { method: 'POST', headers: { ...headers, Accept: 'audio/pcm' }, body }, 'synthesis');
      return { data: await buf(res), container: 'raw' };
    } catch (err) {
      // PCM output is gated on some plans; MP3 is available on all of them.
      if (![401, 403, 422].includes(err.status)) throw err;
      const res = await http(`${url}?output_format=mp3_44100_128`,
        { method: 'POST', headers: { ...headers, Accept: 'audio/mpeg' }, body }, 'synthesis');
      return { data: await buf(res), container: 'mp3' };
    }
  },
};

const aws = {
  label: 'AWS Polly (generative)',
  blurb: 'Amazon\'s generative engine. Needs an IAM key pair and a region.',
  secrets: [
    { name: 'aws-access-key-id', env: 'AWS_ACCESS_KEY_ID', label: 'AWS access key ID' },
    { name: 'aws-secret-access-key', env: 'AWS_SECRET_ACCESS_KEY', label: 'AWS secret access key' },
  ],
  options: [{ key: 'region', env: 'AWS_REGION', label: 'AWS region', default: 'us-east-1' }],
  defaultModel: 'generative',

  sign(cfg, { method, url, body }) {
    return signRequest({
      method,
      url,
      region: cfg.region,
      service: 'polly',
      accessKeyId: cfg['aws-access-key-id'],
      secretAccessKey: cfg['aws-secret-access-key'],
      sessionToken: process.env.AWS_SESSION_TOKEN || null,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body || '',
    });
  },

  async listVoices(cfg) {
    const url = `https://polly.${cfg.region}.amazonaws.com/v1/voices?Engine=generative`;
    const res = await http(url, { headers: this.sign(cfg, { method: 'GET', url }) }, 'voice list');
    return ((await res.json()).Voices || []).map((v) => ({
      id: v.Id,
      name: v.Name || v.Id,
      gender: gender(v.Gender),
      style: (v.SupportedEngines || []).join(', '),
      locale: v.LanguageCode || null,
    }));
  },

  async speak(cfg, { text, voiceId, model }) {
    const url = `https://polly.${cfg.region}.amazonaws.com/v1/speech`;
    // Polly caps PCM at 16 kHz, which is below the pipeline's rate, so take MP3 and let ffmpeg
    // resample — better than interpolating 16 kHz speech up to 24 kHz ourselves.
    const body = JSON.stringify({
      Text: text, VoiceId: voiceId, Engine: model || 'generative', OutputFormat: 'mp3', TextType: 'text',
    });
    const res = await http(url,
      { method: 'POST', headers: this.sign(cfg, { method: 'POST', url, body }), body }, 'synthesis');
    return { data: await buf(res), container: 'mp3' };
  },
};

const google = {
  label: 'Google Cloud TTS (Chirp 3 HD)',
  blurb: 'Chirp 3 HD voices. An API key with the Text-to-Speech API enabled is enough.',
  secrets: [{ name: 'google-tts', env: 'GOOGLE_TTS_API_KEY', label: 'Google Cloud API key' }],
  options: [],
  // The tier is part of the voice name here, so there is no separate model to report or set.
  defaultModel: null,

  async listVoices(cfg) {
    const res = await http(`https://texttospeech.googleapis.com/v1/voices?key=${cfg['google-tts']}`,
      {}, 'voice list');
    return ((await res.json()).voices || [])
      // The catalog carries every legacy tier; this skill is here for the generative ones.
      .filter((v) => /chirp/i.test(v.name))
      .map((v) => ({
        id: v.name,
        name: v.name,
        gender: gender(v.ssmlGender),
        style: /Chirp3/i.test(v.name) ? 'Chirp 3 HD' : 'Chirp',
        locale: (v.languageCodes || [])[0] || null,
        // Chirp 3 HD is the tier this engine is listed under; the earlier Chirp voices stay
        // reachable by name but should not head a shortlist.
        preferred: /Chirp3/i.test(v.name),
      }));
  },

  async speak(cfg, { text, voiceId, sampleRate }) {
    // The voice name carries its own locale, and sending a mismatched one is rejected.
    const languageCode = String(voiceId).split('-').slice(0, 2).join('-');
    const res = await http(`https://texttospeech.googleapis.com/v1/text:synthesize?key=${cfg['google-tts']}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        input: { text },
        voice: { languageCode, name: voiceId },
        audioConfig: { audioEncoding: 'LINEAR16', sampleRateHertz: sampleRate },
      }),
    }, 'synthesis');
    return { data: Buffer.from((await res.json()).audioContent, 'base64'), container: 'wav' };
  },
};

const cartesia = {
  label: 'Cartesia (Sonic)',
  blurb: 'Low-latency Sonic voices, raw PCM straight out.',
  secrets: [{ name: 'cartesia', env: 'CARTESIA_API_KEY', label: 'Cartesia API key' }],
  options: [],
  // Cartesia sunsets model ids and rejects the old ones outright, so this names a generation
  // rather than "latest" — a demo re-rendered next year should sound like the one shipped today.
  defaultModel: 'sonic-3',
  apiVersion: '2024-11-13',

  headers(cfg) {
    return {
      'X-API-Key': cfg.cartesia,
      'Cartesia-Version': this.apiVersion,
      'Content-Type': 'application/json',
    };
  },

  async listVoices(cfg) {
    const res = await http('https://api.cartesia.ai/voices/?limit=100',
      { headers: this.headers(cfg) }, 'voice list');
    const body = await res.json();
    // The endpoint has returned both a bare array and a paginated envelope.
    return (Array.isArray(body) ? body : body.data || []).map((v) => ({
      id: v.id,
      name: v.name,
      gender: gender(v.gender),
      style: v.description || '',
      locale: v.language || null,
    }));
  },

  async speak(cfg, { text, voiceId, model, sampleRate }) {
    const res = await http('https://api.cartesia.ai/tts/bytes', {
      method: 'POST',
      headers: this.headers(cfg),
      body: JSON.stringify({
        model_id: model,
        transcript: text,
        voice: { mode: 'id', id: voiceId },
        language: 'en',
        output_format: { container: 'raw', encoding: 'pcm_s16le', sample_rate: sampleRate },
      }),
    }, 'synthesis');
    return { data: await buf(res), container: 'raw' };
  },
};

const deepgram = {
  label: 'Deepgram (Aura)',
  blurb: 'Aura voices. The voice is the model id, so there is nothing else to choose.',
  secrets: [{ name: 'deepgram', env: 'DEEPGRAM_API_KEY', label: 'Deepgram API key' }],
  options: [],
  defaultModel: null,

  async listVoices(cfg) {
    const res = await http('https://api.deepgram.com/v1/models',
      { headers: { Authorization: `Token ${cfg.deepgram}` } }, 'voice list');
    return ((await res.json()).tts || []).map((m) => {
      const tags = m.metadata?.tags || [];
      return {
        id: m.canonical_name || m.name,
        name: m.name,
        gender: gender(tags.join(' ')),
        style: tags.join(', '),
        locale: (m.languages || [])[0] || null,
        // Aura 2 is the current generation; the originals answer to their names but should not
        // head a shortlist.
        preferred: /aura-2/.test(m.canonical_name || ''),
      };
    });
  },

  async speak(cfg, { text, voiceId, sampleRate }) {
    const url = 'https://api.deepgram.com/v1/speak'
      + `?model=${encodeURIComponent(voiceId)}&encoding=linear16`
      + `&sample_rate=${sampleRate}&container=none`;
    const res = await http(url, {
      method: 'POST',
      headers: { Authorization: `Token ${cfg.deepgram}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    }, 'synthesis');
    // `container=none` should mean raw, but a WAV preamble is stripped defensively.
    return { data: await buf(res), container: 'wav' };
  },
};

const azure = {
  label: 'Microsoft Azure Speech (generative)',
  blurb: 'Azure neural and DragonHD generative voices. Needs a key and the resource region.',
  secrets: [{ name: 'azure-speech', env: 'AZURE_SPEECH_KEY', label: 'Azure Speech resource key' }],
  options: [{ key: 'region', env: 'AZURE_SPEECH_REGION', label: 'Azure region, e.g. eastus' }],
  defaultModel: null,

  async listVoices(cfg) {
    const res = await http(
      `https://${cfg.region}.tts.speech.microsoft.com/cognitiveservices/voices/list`,
      { headers: { 'Ocp-Apim-Subscription-Key': cfg['azure-speech'] } }, 'voice list'
    );
    return (await res.json()).map((v) => ({
      id: v.ShortName,
      name: v.DisplayName || v.ShortName,
      gender: gender(v.Gender),
      // DragonHD is Azure's generative tier; saying so is the whole reason to pick one.
      style: [/DragonHD/i.test(v.ShortName) ? 'generative (DragonHD)' : v.VoiceType,
        ...(v.StyleList || [])].filter(Boolean).join(', '),
      locale: v.Locale || null,
    }));
  },

  async speak(cfg, { text, voiceId, sampleRate }) {
    const locale = String(voiceId).split('-').slice(0, 2).join('-');
    const ssml = `<speak version='1.0' xml:lang='${locale}'>`
      + `<voice name='${xml(voiceId)}'>${xml(text)}</voice></speak>`;
    const res = await http(`https://${cfg.region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': cfg['azure-speech'],
        'Content-Type': 'application/ssml+xml',
        // Azure names the rate in the format rather than a parameter, so it must be one it offers.
        'X-Microsoft-OutputFormat': sampleRate === 24000
          ? 'raw-24khz-16bit-mono-pcm' : 'raw-16khz-16bit-mono-pcm',
        'User-Agent': 'ava-poc-demo',
      },
      body: ssml,
    }, 'synthesis');
    return { data: await buf(res), container: sampleRate === 24000 ? 'raw' : 'wav' };
  },
};

export const PROVIDERS = { elevenlabs, aws, google, cartesia, deepgram, azure };

export const PROVIDER_IDS = Object.keys(PROVIDERS);

export function getProvider(id) {
  const p = PROVIDERS[id];
  if (!p) {
    throw new Error(`unknown TTS provider "${id}". Known: ${PROVIDER_IDS.join(', ')}`);
  }
  return p;
}

// ------------------------------------------------------------- credentials

/** Every secret and setting an engine needs, and where each one would come from. */
export function requirements(id) {
  const p = getProvider(id);
  return { secrets: p.secrets, options: p.options || [] };
}

/**
 * Collect what the engine needs to authenticate, without asking for anything that is already
 * available. Returns the config when it is complete, or the list of what is missing so the
 * caller can decide whether to prompt, ask the facilitator, or stop with an explanation.
 *
 * Non-secret settings — a region — may also come from the recording, because they are part of
 * how this demo was built rather than a property of the machine building it.
 */
export function resolveConfig(id, { settings = {} } = {}) {
  const p = getProvider(id);
  const cfg = {};
  const missing = [];

  for (const s of p.secrets) {
    const { value } = resolveSecret(s.name, s.env);
    if (value) cfg[s.name] = value;
    else missing.push({ kind: 'secret', ...s });
  }

  for (const o of p.options || []) {
    const value = settings[o.key] || process.env[o.env] || o.default || null;
    if (value) cfg[o.key] = value;
    else missing.push({ kind: 'option', ...o });
  }

  return { cfg, missing, provider: p };
}

/**
 * Ask for the missing pieces at the terminal and store the secrets in the OS keystore, so the
 * question is asked once per machine rather than once per render. Only possible with a terminal
 * attached; when there is none the caller must surface the instruction instead, because silently
 * hanging on a read that will never arrive is the worst of the available failures.
 */
export async function promptForMissing(id, missing, cfg) {
  if (!process.stdin.isTTY) return { cfg, stillMissing: missing };

  const { label } = getProvider(id);
  console.log(`\n${label} needs credentials this machine does not have yet.`);
  const stillMissing = [];

  for (const m of missing) {
    const value = await readSecretLine(`  ${m.label}: `);
    if (!value) { stillMissing.push(m); continue; }
    cfg[m.kind === 'secret' ? m.name : m.key] = value;
    if (m.kind === 'secret') {
      setSecret(m.name, value);
      console.log(`  stored in ${backendName()}`);
    }
  }
  return { cfg, stillMissing };
}

/** The exact commands a reader should run, for when there is no terminal to ask at. */
export function credentialHelp(id) {
  const { secrets, options } = requirements(id);
  const lines = [];
  for (const s of secrets) {
    lines.push(`    node credentials.mjs set ${s.name}      # ${s.label}`);
  }
  for (const o of options) {
    lines.push(`    set ${o.env} in the environment, or voice.tts.${o.key} in the recording`
      + `   # ${o.label}`);
  }
  return lines.join('\n');
}

// --------------------------------------------------------- picking a voice

/**
 * Score a voice against a persona so the skill can propose a shortlist instead of making the
 * facilitator read a catalog of several hundred names.
 *
 * Gender is the only hard filter, because getting it wrong is the one mistake an audience hears
 * immediately. Everything else nudges the ranking: the style words an author writes ("warm",
 * "calm", "British") are matched against whatever free text the provider publishes, which varies
 * enormously between engines and is why this ranks rather than filters.
 */
const TAG = /^[a-z]{2,3}(-[a-z0-9]+)?$/;

/**
 * What language the call is in, which is what keeps a shortlist in the right one: without it a
 * Japanese voice whose description happens to say "conversational" outranks an English voice that
 * does not, and the engine will happily read English text with it.
 */
export function callLanguage(rec = {}) {
  return rec.voice?.tts?.language || rec.voice?.language || rec.language || 'en-US';
}

/**
 * ElevenLabs describes a voice by its accent — "american", "quebec" — where Google and Deepgram
 * use a language tag. Mapping the common accents onto tags lets one persona be scored against
 * either kind of catalog; an unmapped accent is left alone and compared as a word.
 */
const ACCENT_TAG = {
  american: 'en-us',
  british: 'en-gb',
  english: 'en-gb',
  australian: 'en-au',
  canadian: 'en-ca',
  irish: 'en-ie',
  scottish: 'en-gb',
  indian: 'en-in',
  nigerian: 'en-ng',
  'new zealand': 'en-nz',
  'south african': 'en-za',
  quebec: 'fr-ca',
  french: 'fr-fr',
  german: 'de-de',
  italian: 'it-it',
  brazilian: 'pt-br',
  'beijing mandarin': 'cmn-cn',
};

function normalizeLocale(value) {
  const v = String(value).trim().toLowerCase().replace(/_/g, '-');
  return ACCENT_TAG[v] || v;
}

/**
 * How well two locale tags match, language and region weighed separately. The engines disagree
 * about how much of a tag to publish — Deepgram says "en" where Google says "en-US" — so a plain
 * prefix test scores every English voice the same as a Spanish one against a persona asking for
 * en-US, which is how a Spanish voice came to be offered for an American caller. The wrong
 * language is disqualifying; the wrong region is only an accent.
 */
function localeScore(want, have) {
  const w = normalizeLocale(want);
  const h = normalizeLocale(have);
  // An accent nobody has mapped to a language tag can still be compared to an identical one.
  if (!TAG.test(w) || !TAG.test(h)) return w === h ? 2 : -2;

  const [wantLang, wantRegion] = w.split('-');
  const [haveLang, haveRegion] = h.split('-');
  if (wantLang !== haveLang) return -4;
  if (!wantRegion || !haveRegion) return 1;
  return wantRegion === haveRegion ? 2 : -1;
}

export function scoreVoice(voice, persona = {}) {
  const want = {
    gender: persona.gender ? String(persona.gender).toLowerCase() : null,
    locale: persona.locale ? String(persona.locale).toLowerCase() : null,
    words: String(persona.style || '').toLowerCase().split(/[\s,]+/).filter(Boolean),
  };
  if (want.gender && voice.gender && voice.gender !== want.gender) return -1;

  let score = 0;
  if (want.gender && voice.gender === want.gender) score += 3;
  // An engine may flag the tier it would rather be judged on.
  if (voice.preferred) score += 2;
  // A wrong accent is heard as a different person, so a mismatch is penalised rather than merely
  // unrewarded: otherwise any conversational voice outranks a same-accent one and the shortlist
  // offers a Mandarin voice as the alternative to a British one.
  if (want.locale && voice.locale) score += localeScore(want.locale, String(voice.locale).toLowerCase());

  const haystack = `${voice.name} ${voice.style || ''} ${voice.locale || ''}`.toLowerCase();
  for (const w of want.words) if (w.length > 2 && haystack.includes(w)) score += 2;

  // This is always a phone call, so a voice the engine describes as conversational beats one
  // built for narration or advertising. Without this every voice of the right gender ties and
  // the shortlist degenerates into whichever names sort first.
  if (/conversation/.test(haystack)) score += 2;
  if (/narrat|audiobook|advertis|news|character/.test(haystack)) score -= 1;

  // A voice the provider says nothing about is still usable, just not evidence of a match.
  if (!voice.gender && want.gender) score -= 1;
  return score;
}

/**
 * The top `limit` voices for a persona, each with the reason it scored, and never repeating a
 * voice already assigned to another speaker — two speakers sharing a voice ruins a call faster
 * than either of them sounding slightly wrong.
 */
export function suggestVoices(voices, persona = {}, { limit = 3, taken = [] } = {}) {
  const used = new Set([taken].flat().filter(Boolean));
  const ranked = voices
    .filter((v) => !used.has(v.id))
    .map((v) => ({ voice: v, score: scoreVoice(v, persona) }))
    .filter((r) => r.score >= 0)
    .sort((a, b) => b.score - a.score || a.voice.name.localeCompare(b.voice.name));

  // Catalogs carry several distinct voices under one display name. Offering "Adam, Adam, Alberto"
  // asks the facilitator to choose between two things they cannot tell apart on the page.
  const seen = new Set();
  return ranked
    .filter((r) => {
      const n = r.voice.name.toLowerCase();
      return seen.has(n) ? false : seen.add(n);
    })
    .slice(0, limit)
    .map((r) => ({
      ...r.voice,
      why: [
        r.voice.gender ? `${r.voice.gender} voice` : 'gender not published',
        r.voice.locale || null,
        r.voice.style || null,
      ].filter(Boolean).join(' · '),
    }));
}
