let escpos = require('escpos');
escpos.USB = require('escpos-usb');
let express = require('express');
const path = require('path');
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');

let app = express();
let port = 3001;

// Model for webcam-frame analysis — must support image input. Passed
// explicitly on session creation because the shared background service
// otherwise falls back to its own default (a non-vision free model).
const AI_MODEL = { providerID: 'openrouter', id: 'z-ai/glm-5.3-flash' };

// Knowledge base: grows image by image. Every frame, the model renews
// knowledge.md based on what it already "knows" plus the new frame.
const KB_PATH = path.join(__dirname, 'knowledge.md');

// Verbatim robot-observation prompt, followed (at request time) by the
// current file contents so the model can renew rather than restart.
const KB_PROMPT =
  'You are a robot that possesses one eye and a mouth. Observe and learn the ' +
  'environment that you are in. Do not have any assumption for how you should ' +
  'behave as a person in this environment. For example, do not think you ' +
  'should be waiting for a plane if you see yourself in an airport. Instead, ' +
  'learn how you should behave as a human by observing other humans in the ' +
  'image. Save your observation and learning process in the md file. Renew ' +
  'the md file based on the previous one every time you receive a new image.';

let device = null;   // created lazily on first print request
let printer = null;  // so the server still runs when the printer is unplugged
let logoImg;

function getPrinter() {
  if (printer) return printer;
  device = new escpos.USB(0x0483, 0x5720);  // old model
  //device = new escpos.USB(0x09c5, 0x0668);  // new model (images don't seem to work)
  printer = new escpos.Printer(device);
  return printer;
}

app.use(express.static('public'));

// Allow the page to be served from another dev server (e.g. VS Code Live
// Server on :5500) and still reach this API on :3001.
app.use(function(req, res, next) {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

escpos.Image.load(path.join(__dirname, 'logo.png'), function(img) {
  console.log("Loaded logo image");
  logoImg = img;
});

app.get('/:price/p', function(req, res) {
  console.log("Received printer request");

  if (!req.params.price) {
    res.send('Invalid price');
    return;
  }

  try {
    try {
      getPrinter(); // sets device + printer globals, throws if unplugged
    } catch (e) {
      res.status(500).send('Printer not connected: ' + e.message);
      return;
    }
    device.open(function(err) {
      printer.align('ct').image(logoImg, 's8').then(function() {
        printer.feed(3);
        printer.qrimage('https://github.com/song940/node-escpos', function(err) {
          printer.text(req.params.price + " RMB");
          printer.cut().close();
          res.send('OK');
        });
      });
    });
  } catch (e) {
    console.warn("Printing error: " + e);
  }
});

// Async version of the opencode CLI call — keeps the event loop free so the
// server stays responsive (page reloads, static files, other requests) while
// the AI works. Redirects output to temp files because the CLI truncates pipes.
function oc(method, route, data, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const stamp = Date.now() + '-' + Math.random().toString(36).slice(2);
    const outFile = path.join(os.tmpdir(), 'oc-' + stamp + '.json');
    const errFile = path.join(os.tmpdir(), 'oc-' + stamp + '.err');
    const fd = fs.openSync(outFile, 'w');
    const efd = fs.openSync(errFile, 'w');
    const args = ['api', method, route];
    if (data !== undefined) args.push('--data', JSON.stringify(data));

    const child = spawn('opencode', args, { stdio: ['ignore', fd, efd] });
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch {}
      fs.closeSync(fd);
      fs.closeSync(efd);
      reject(new Error(`opencode ${method} ${route} timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);

    child.on('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fs.closeSync(fd);
      fs.closeSync(efd);
      try {
        if (code !== 0) {
          const errText = fs.readFileSync(errFile, 'utf8').trim();
          reject(new Error(`opencode ${method} ${route} failed (exit ${code}): ${errText || 'no stderr'}`));
        } else {
          const out = fs.readFileSync(outFile, 'utf8');
          resolve(out.trim() ? JSON.parse(out) : {});
        }
      } finally {
        try { fs.unlinkSync(outFile); } catch {}
        try { fs.unlinkSync(errFile); } catch {}
      }
    });

    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fs.closeSync(fd);
      fs.closeSync(efd);
      reject(new Error(`opencode ${method} ${route} failed: ${e.message}`));
    });
  });
}

// Full ask-the-AI flow: create a session (with AI_MODEL) -> attach the image
// file -> wait for completion -> return the assistant's text reply.
// timeoutMs applies to the wait step (the slowest part).
async function askAI(filePath, prompt, timeoutMs = 120000) {
  const session = await oc('post', '/api/session', { title: 'webcam frame', model: AI_MODEL });
  const id = session.data.id;

  await oc('post', `/api/session/${id}/prompt`, {
    text: prompt,
    files: [{ uri: 'file://' + filePath, name: 'frame.jpg' }],
  });

  await oc('post', `/api/experimental/session/${id}/wait`, undefined, timeoutMs);

  const msgs = (await oc('get', `/api/session/${id}/message`)).data || [];
  // messages are newest-first; find the newest assistant message with text
  const withText = msgs.filter(
    (m) => m.type === 'assistant' && (m.content || []).some((p) => p.type === 'text' && p.text.trim())
  );
  return withText.length
    ? withText[0].content.filter((p) => p.type === 'text').map((p) => p.text).join('\n').trim()
    : '';
}

// Models like to wrap file output in ``` fences; those must not end up in the
// saved file. Only strips when the WHOLE reply is a single fenced block.
function stripFences(text) {
  const m = text.match(/^```[a-zA-Z0-9]*\n([\s\S]*?)\n?```\s*$/);
  return m ? m[1] : text;
}

// One knowledge-base update cycle: read knowledge.md, ask the model to renew
// it given the new frame, write it back. A promise-chain lock serializes
// updates so overlapping requests can't interleave read-modify-write cycles.
let kbChain = Promise.resolve();
function updateKnowledge(filePath) {
  const run = kbChain.then(async function() {
    const previous = fs.existsSync(KB_PATH) ? fs.readFileSync(KB_PATH, 'utf8') : '';
    const prompt =
      KB_PROMPT +
      '\n\n--- CURRENT CONTENTS OF THE MD FILE (renew them based on the attached image) ---\n' +
      (previous.trim() || '(the file is empty — this is your very first observation; start it)') +
      '\n--- END OF CURRENT CONTENTS ---\n\n' +
      'Return ONLY the complete renewed markdown file content — no commentary, no code fences.';

    const reply = await askAI(filePath, prompt, 150000);
    if (!reply.trim()) throw new Error('knowledge-base reply was empty; knowledge.md left untouched');

    fs.writeFileSync(KB_PATH, stripFences(reply) + '\n');
    return reply;
  });
  kbChain = run.catch(function() {}); // keep the chain alive after failures
  return run;
}

// POST /ai — the browser sends a webcam frame (JPEG data URL) + prompt;
// the server runs TWO outputs in parallel:
//   1. a fresh description of the frame (returned as `reply`, shown on the page)
//   2. a renewal of the growing knowledge base (saved to knowledge.md)
app.post('/ai', express.json({ limit: '20mb' }), async function(req, res) {
  const { image, prompt } = req.body || {};
  if (!image || !image.startsWith('data:image')) {
    return res.status(400).json({ error: 'Missing image data URL' });
  }

  // save the frame to a temp file
  const file = path.join(os.tmpdir(), 'frame-' + Date.now() + '.jpg');
  fs.writeFileSync(file, Buffer.from(image.split(',')[1], 'base64'));
  console.log(`POST /ai — frame ${fs.statSync(file).size} bytes, prompt: "${prompt || '(default)'}"`);

  // Detect a real client disconnect on the RESPONSE object.
  // Note: req 'close' fires as soon as the body is parsed, so it can't be
  // used here — it would make clientGone true immediately and drop the reply.
  let clientGone = false;
  res.on('close', () => {
    if (!res.writableFinished) clientGone = true;
  });

  try {
    const [descRes, kbRes] = await Promise.allSettled([
      askAI(file, prompt || 'Describe what you see in this webcam frame. Be brief.'),
      updateKnowledge(file),
    ]);

    const reply = descRes.status === 'fulfilled' ? descRes.value : '';
    const knowledge = kbRes.status === 'fulfilled' ? kbRes.value : null;
    const errors = [];
    if (descRes.status === 'rejected') errors.push('describe: ' + descRes.reason.message);
    if (kbRes.status === 'rejected') errors.push('knowledge: ' + kbRes.reason.message);

    if (descRes.status === 'fulfilled') {
      console.log(`POST /ai — reply: "${reply.slice(0, 80)}${reply.length > 80 ? '...' : ''}"`);
    }
    if (kbRes.status === 'fulfilled') {
      console.log(`POST /ai — knowledge.md renewed (${knowledge.length} chars)`);
    }
    if (errors.length) console.warn('POST /ai — partial failure:', errors.join('; '));

    if (!clientGone) {
      if (descRes.status === 'rejected' && kbRes.status === 'rejected') {
        res.status(500).json({ error: errors.join('; ') });
      } else {
        // Same {reply} shape as before (the browser reads reply/error);
        // knowledge is the full renewed markdown, null if that task failed.
        res.json({ reply, knowledge, errors: errors.length ? errors : undefined });
      }
    }
  } catch (e) {
    console.error('POST /ai error:', e.message);
    if (!clientGone) res.status(500).json({ error: String(e.message || e) });
  }
});

// Peek at the growing knowledge base, e.g. http://localhost:3001/knowledge
app.get('/knowledge', function(req, res) {
  if (!fs.existsSync(KB_PATH)) {
    return res.status(404).send('No knowledge base yet — send a frame first.');
  }
  res.type('text/markdown; charset=utf-8').send(fs.readFileSync(KB_PATH, 'utf8'));
});

// Every server start begins a fresh observation run: knowledge.md is reset
// to its empty default, discarding the previous run's accumulated knowledge.
try {
  fs.writeFileSync(KB_PATH, '');
  console.log('Knowledge base reset to empty (knowledge.md)');
} catch (e) {
  console.warn('Could not reset knowledge base:', e.message);
}

app.listen(port, function() {
  console.log('Example app listening on port ' + port);
}).on('error', function(e) {
  if (e.code === 'EADDRINUSE') {
    console.error(`Port ${port} is already in use. Another server.js is probably running.
Kill it first:  kill $(lsof -ti :${port})`);
    process.exit(1);
  }
  throw e;
});
