#!/usr/bin/env node
// camera.js — capture a webcam frame and send it to OpenCode AI for analysis.
//
// Usage:
//   node camera.js                 # one-shot: capture + ask the AI
//   node camera.js --ask "prompt"  # custom question
//   node camera.js --print         # after analysis, print a receipt with the detected price
//
// First run: macOS will ask for camera permission for your terminal app. Allow it once.

const { execFileSync, execFile } = require('child_process');
const path = require('path');

const SNAPSHOT = path.join(__dirname, 'snapshot');
const CAPTURE = path.join(__dirname, 'capture.jpg');

// Model for image analysis — must support image input. Passed explicitly on
// session creation because the shared background service otherwise falls back
// to its own default (a non-vision free model).
const AI_MODEL = { providerID: 'openrouter', id: 'z-ai/glm-5.3-flash' };

function capture() {
  console.log('Capturing from webcam...');
  execFileSync(SNAPSHOT, [CAPTURE], { stdio: 'inherit' });
  console.log('Saved ' + CAPTURE);
}

function oc(method, route, data) {
  const args = ['api', method, route];
  if (data !== undefined) args.push('--data', JSON.stringify(data));
  const out = execFileSync('opencode', args, { encoding: 'utf8' });
  return out.trim() ? JSON.parse(out) : {};
}

function askOpenCode(prompt) {
  const session = oc('post', '/api/session', { title: 'camera capture', model: AI_MODEL });
  const id = session.data.id;
  console.log('Session: ' + id);

  oc('post', `/api/session/${id}/prompt`, {
    text: prompt,
    files: [{ uri: 'file://' + CAPTURE, name: 'capture.jpg' }],
  });

  console.log('Waiting for AI response...');
  oc('post', `/api/experimental/session/${id}/wait`);

  const msgs = oc('get', `/api/session/${id}/message`).data;
  const last = msgs.filter((m) => m.type === 'assistant').pop();
  if (!last) return null;

  const parts = last.content || [];
  const text = parts
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('\n');
  return text;
}

function main() {
  const args = process.argv.slice(2);
  const askIdx = args.indexOf('--ask');
  const prompt =
    askIdx !== -1 && args[askIdx + 1]
      ? args[askIdx + 1]
      : 'Look at this photo. What is it? Be brief.';

  capture();
  const answer = askOpenCode(prompt);
  console.log('\n=== AI says ===\n' + answer);
}

function sendtoAI() {
  main();
}