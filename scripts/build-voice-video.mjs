#!/usr/bin/env node
'use strict';

/**
 * build-voice-video.mjs — recording.json in, call-demo.mp4 out.
 *
 * Runs the three transcript-driven stages in order and then writes the finished video back into
 * recording.json's voice block, so `generate-demo.mjs --both` picks it up with no hand editing.
 * Each stage is also runnable on its own (see scripts/voice/) when you want to tune one of them.
 *
 *   1. synth-call.mjs   speak the transcript  → call-mix.wav + data.js
 *   2. plan-scenes.mjs  derive the visuals    → scenes.json
 *   3. render-call.mjs  frames + encode       → assets/call-demo.mp4
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INTRO = 6.0; // must match app.js; chapter times are seconds into the finished MP4

const USAGE = `
Usage: node build-voice-video.mjs --recording <recording.json> [options]

  --recording <file>    The demo recording (required)
  --format <9x16|16x9>  Aspect ratio (default: from recording.voice.format, else 9x16)
  --provider <id>       Speech engine (default: recording.voice.tts.provider, else elevenlabs)
  --agent-voice <v>     Voice name or id for the AVA
  --caller-voice <v>    Voice name or id for the caller
  --replan              Rebuild scenes.json, discarding hand edits
  --contact-sheet       Stop after sample frames so you can check the layout
  --estimate            Project the finished size and stop, without rendering
  --max-mb <n>          Stop before rendering if the projection exceeds this (default: 20)
  --accept-size         Render regardless of the projection
  --crf <n>             Pass a quality level through to the encode (default: 25)
  --dry-run             Report the synthesis cost and stop
  --sync-only           Refresh recording.json's voice block from the existing
                        build artifacts, without re-running any stage

Requires a speech-engine API key (see credentials.mjs status), Playwright (Chromium) and ffmpeg.
`;

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--recording') out.recording = argv[++i];
    else if (a === '--format') out.format = argv[++i];
    else if (a === '--provider') out.provider = argv[++i];
    else if (a === '--agent-voice') out.agentVoice = argv[++i];
    else if (a === '--caller-voice') out.callerVoice = argv[++i];
    else if (a === '--replan') out.replan = true;
    else if (a === '--contact-sheet') out.sheet = true;
    else if (a === '--estimate') out.estimate = true;
    else if (a === '--max-mb') out.maxMb = Number(argv[++i]);
    else if (a === '--accept-size') out.acceptSize = true;
    else if (a === '--crf') out.crf = argv[++i];
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--sync-only') out.syncOnly = true;
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

function run(script, argv) {
  const r = spawnSync(process.execPath, [path.join(HERE, script), ...argv], { stdio: 'inherit' });
  if (r.status !== 0) {
    console.error(`build-voice-video: ${path.basename(script)} failed (exit ${r.status}).`);
    process.exit(r.status || 1);
  }
}

/** Same, but hands back what the stage printed so the projection can be read out of it. */
function runCapture(script, argv) {
  const r = spawnSync(process.execPath, [path.join(HERE, script), ...argv], { encoding: 'utf8' });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status !== 0) {
    console.error(`build-voice-video: ${path.basename(script)} failed (exit ${r.status}).`);
    process.exit(r.status || 1);
  }
  return r.stdout || '';
}

function readData(file) {
  const m = fs.readFileSync(file, 'utf8').match(/window\.DATA\s*=\s*([\s\S]+?);\s*$/);
  return JSON.parse(m[1]);
}

function main() {
  const args = parseArgs(process.argv);
  if (args.help || !args.recording) {
    console.log(USAGE.trim());
    process.exit(args.recording ? 0 : 1);
  }

  const recPath = path.resolve(args.recording);
  if (!fs.existsSync(recPath)) {
    console.error(`build-voice-video: no recording at ${recPath}`);
    process.exit(66);
  }
  const demoDir = path.dirname(recPath);
  const outDir = path.join(demoDir, 'voice-build');

  // Tuning a single stage by hand leaves the recording's voice block describing the previous
  // build. This re-reads the artifacts already on disk and rewrites the block from them, without
  // re-spending the ten minutes the render costs.
  if (args.syncOnly) {
    syncVoiceBlock(recPath, demoDir, outDir);
    return;
  }

  const synthArgs = ['--recording', recPath];
  if (args.provider) synthArgs.push('--provider', args.provider);
  if (args.agentVoice) synthArgs.push('--agent-voice', args.agentVoice);
  if (args.callerVoice) synthArgs.push('--caller-voice', args.callerVoice);
  if (args.dryRun) synthArgs.push('--dry-run');
  run('voice/synth-call.mjs', synthArgs);
  if (args.dryRun) return;

  const planArgs = ['--recording', recPath];
  if (args.format) planArgs.push('--format', args.format);
  if (args.replan) planArgs.push('--force');
  run('voice/plan-scenes.mjs', planArgs);

  const crfArgs = args.crf ? ['--crf', args.crf] : [];

  // Project the size before committing to a render that can run for ten minutes. The duration is
  // already exact once the speech exists, so this is a cheap, accurate gate rather than a guess.
  if (!args.sheet) {
    const maxMb = Number.isFinite(args.maxMb) ? args.maxMb : 20;
    const est = runCapture('voice/render-call.mjs', ['--recording', recPath, '--estimate', ...crfArgs]);
    const mb = parseFloat((est.match(/projected ([\d.]+) MB/) || [])[1]);
    if (args.estimate) return;
    if (Number.isFinite(mb) && mb > maxMb && !args.acceptSize) {
      console.error(`\nbuild-voice-video: stopping before the render — this would be about ` +
        `${mb.toFixed(1)} MB, over the ${maxMb} MB limit.`);
      console.error('  Agree the trade with the facilitator, then re-run with one of:');
      console.error(`    --crf ${Number(args.crf || 25) + 3}         roughly 25% smaller, content unchanged`);
      console.error('    scenes.json "waves"  lighter background — about half the file, no content lost');
      console.error('    trim the conversation in recording.json — cached lines are not re-spoken');
      console.error(`    --accept-size        render it at ~${mb.toFixed(1)} MB as it stands`);
      process.exit(75);
    }
  }

  run('voice/render-call.mjs', [
    '--recording', recPath,
    ...crfArgs,
    ...(args.sheet ? ['--contact-sheet'] : []),
  ]);
  if (args.sheet) return;

  syncVoiceBlock(recPath, demoDir, outDir);
}

/** Rewrite recording.json's voice block from the build artifacts on disk. */
function syncVoiceBlock(recPath, demoDir, outDir) {
  const rec = JSON.parse(fs.readFileSync(recPath, 'utf8'));
  const data = readData(path.join(outDir, 'data.js'));
  const scenes = JSON.parse(fs.readFileSync(path.join(outDir, 'scenes.json'), 'utf8'));
  const video = path.join(demoDir, 'assets', 'call-demo.mp4');
  const poster = path.join(demoDir, 'assets', 'call-demo-poster.png');

  const firstUseCase = (rec.useCases || [])[0];
  rec.voice = {
    ...(rec.voice || {}),
    source: 'transcript',
    videoFile: 'assets/call-demo.mp4',
    ...(fs.existsSync(poster) ? { poster: 'assets/call-demo-poster.png' } : {}),
    format: scenes.format,
    title: (rec.voice && rec.voice.title) || `Inbound call — ${firstUseCase ? firstUseCase.title : 'AVA demo'}`,
    agentName: scenes.agentName,
    callerName: scenes.callerName,
    // Chapter marks are seconds into the finished MP4, so the intro has to be added back on.
    capabilities: scenes.caps.map((c) => ({
      at: +(INTRO + c.at).toFixed(1),
      title: c.title,
      subtitle: c.subtitle,
    })),
    outcomes: scenes.outcome.tiles.map((t) => ({ label: t.label, value: t.value })),
    transcript: data.segs.map((s) => ({
      at: +(INTRO + s.start).toFixed(1),
      // Keyed on the speaker rather than the channel: a person who took over after a hand-off
      // shares the agent's channel, and attributing their words to the AVA is exactly the
      // confusion the hand-off scene exists to dispel.
      speaker: s.who === 'human' || s.who === 'navigator' ? s.who
        : s.who === 'caller' || s.ch === 'L' ? 'caller' : 'agent',
      // Carried for agent lines too, so the transcript rail names which AVA answered.
      ...(s.speaker ? { speakerName: s.speaker } : {}),
      text: s.text,
    })),
  };

  fs.writeFileSync(recPath, `${JSON.stringify(rec, null, 2)}\n`);

  const mb = fs.existsSync(video) ? (fs.statSync(video).size / 1048576).toFixed(1) : '?';
  console.log(`\nbuild-voice-video: done — ${mb} MB, ${scenes.format}`);
  console.log(`  recording.json voice block updated (${rec.voice.capabilities.length} chapters,` +
    ` ${rec.voice.transcript.length} transcript lines)`);
  console.log('  Next: node scripts/generate-demo.mjs --recording "' + recPath + '"');
}

main();
