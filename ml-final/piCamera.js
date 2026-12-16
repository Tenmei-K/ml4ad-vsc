#!/usr/bin/env node
// piCamera.js — grab a frame from the Raspberry Pi camera and send it to
// OpenCode AI for analysis.
//
// The Pi runs a tiny HTTP server that serves its latest camera frame at
//   http://<pi-address>:3000/camera.jpg
// (same endpoint the browser page uses in public/piRequest.js).
//
// Usage:
//   node piCamera.js                  # one-shot: fetch frame + ask the AI
//   node piCamera.js --ask "prompt"   # custom question
//   node piCamera.js --pi 10.0.0.5    # override the Pi address
//   node piCamera.js --loop 30        # keep asking every 30 seconds
//
// The Pi address can also be set with the PI_ADDRESS environment variable;
// it defaults to the address hardcoded in public/piRequest.js.

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const PI_ADDRESS = process.env.PI_ADDRESS || '10.209.67.151';
const PI_PORT = 3000;
const CAPTURE = path.join(__dirname, 'pi-capture.jpg');

// Model for image analysis — must support image input. Passed explicitly on
// session creation because the shared background service otherwise falls back
// to its own default (a non-vision free model).
const AI_MODEL = { providerID: 'openrouter', id: 'z-ai/glm-5.3-flash' };

// Download the latest frame from the Pi into CAPTURE. Resolves with the file
// size in bytes; rejects if the Pi is unreachable or the response does not
// look like a JPEG (e.g. an HTML error page from a wrong address).
function downloadFrame(piAddress) {
  const url = 'http://' + piAddress + ':' + PI_PORT + '/camera.jpg';
  console.log('Fetching frame from ' + url + ' ...');
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('https') ? https : http).get(url, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('Pi returned HTTP ' + res.statusCode + ' for ' + url));
      }
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        // A real camera frame is a JPEG: starts with the FFD8 marker.
        if (buf.length < 2 || buf[0] !== 0xff || buf[1] !== 0xd8) {
          return reject(new Error(
            'Response from the Pi is not a JPEG (' + buf.length + ' bytes) — ' +
            'check that ' + url + ' serves the camera frame'
          ));
        }
        fs.writeFileSync(CAPTURE, buf);
        resolve(buf.length);
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => {
      req.destroy(new Error('Timed out connecting to the Pi after 15s'));
    });
  });
}

function oc(method, route, data) {
  const args = ['api', method, route];
  if (data !== undefined) args.push('--data', JSON.stringify(data));
  const out = execFileSync('opencode', args, { encoding: 'utf8' });
  return out.trim() ? JSON.parse(out) : {};
}

function askOpenCode(prompt) {
  const session = oc('post', '/api/session', { title: 'pi camera capture', model: AI_MODEL });
  const id = session.data.id;
  console.log('Session: ' + id);

  oc('post', `/api/session/${id}/prompt`, {
    text: prompt,
    files: [{ uri: 'file://' + CAPTURE, name: 'pi-capture.jpg' }],
  });

  console.log('Waiting for AI response...');
  oc('post', `/api/experimental/session/${id}/wait`);

  const msgs = oc('get', `/api/session/${id}/message`).data;
  const last = msgs.filter((m) => m.type === 'assistant').pop();
  if (!last) return null;

  const parts = last.content || [];
  return parts
    .filter((p) => p.type === 'text')
    .map((p) => p.text)
    .join('\n');
}

async function runOnce(prompt) {
  const size = await downloadFrame(PI_ADDRESS);
  console.log('Saved ' + CAPTURE + ' (' + size + ' bytes)');
  const answer = askOpenCode(prompt);
  console.log('\n=== AI says ===\n' + answer);
}

function main() {
  const args = process.argv.slice(2);

  const piIdx = args.indexOf('--pi');
  if (piIdx !== -1 && args[piIdx + 1]) process.env.PI_ADDRESS = args[piIdx + 1];

  const askIdx = args.indexOf('--ask');
  const prompt =
    askIdx !== -1 && args[askIdx + 1]
      ? args[askIdx + 1]
      : 'Look at this photo. What is it? Be brief.';

  const loopIdx = args.indexOf('--loop');
  if (loopIdx !== -1) {
    const seconds = parseInt(args[loopIdx + 1], 10) || 30;
    console.log('Looping every ' + seconds + 's — Ctrl+C to stop.');
    (async function tick() {
      try {
        await runOnce(prompt);
      } catch (e) {
        console.error('Error: ' + e.message);
      }
      setTimeout(tick, seconds * 1000);
    })();
  } else {
    runOnce(prompt).catch((e) => {
      console.error('Error: ' + e.message);
      process.exit(1);
    });
  }
}

main();
