let express = require('express');
const path = require('path');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');

let app = express();
let port = 3001;

// Model for webcam-frame analysis — must support image input. Passed
// explicitly on session creation because the shared background service
// otherwise falls back to its own default (a non-vision free model).
const AI_MODEL = { providerID: 'openrouter', id: 'z-ai/glm-5.3-flash' };

// Knowledge base: one fixed structure, renewed in place image by image.
// knowledge.md holds the latest version with "+"/"-" change markers against
// the previous version; kbClean (below) holds the marker-free text the model
// renews and that the next renewal is diffed against.
const KB_PATH = path.join(__dirname, 'knowledge.md');
const KB_DEFAULT_PATH = path.join(__dirname, 'knowledge-default.md');

// Line budgets. knowledge.md (the saved file, which carries "+"/"-" change
// markers) must never exceed KB_MAX_LINES. The clean working copy the model
// renews is kept under KB_CLEAN_MAX_LINES: a changed line costs two marked
// lines ("- old" + "+ new"), so an 18-line clean keeps the marked file inside
// 25 on ordinary frames. The fixed skeleton (title, quotes, 7 "###" headings,
// 3 labels) already takes ~14 of those lines, so when a trim is needed blank
// lines go first (no knowledge in them), then "-" lines, then content — any
// overflow costs the old-state view before it costs current knowledge.
const KB_MAX_LINES = 15;
const KB_CLEAN_MAX_LINES = 18;

// Verbatim robot-observation prompt, followed (at request time) by the
// current file contents so the model can renew rather than restart.
const KB_PROMPT =
  'You are a robot that possesses one eye and a mouth. Observe and learn the ' +
  'environment that you are in. Do not have any assumption for how you should ' +
  'behave as a person in this environment. For example, do not think you ' +
  'should be waiting for a plane if you see yourself in an airport. Instead, ' +
  'learn how you should behave as a human by observing other humans in the ' +
  'image. Keep what you merely SEE — the scene, the environment, where each ' +
  'person is — SHORT: at most one brief content line for each of those. The ' +
  'heart of the file is "What I learn about being a human here": make it the ' +
  'LONGEST section, with several content lines about how the humans behave and ' +
  'what their habits, moods and interactions teach you. Save your observation ' +
  'and learning process in the md file. Renew ' +
  'the md file based on the previous one every time you receive a new image. ' +
  'Write the file ONLY in English — every line of it, including the title and ' +
  'the quote block. If text in the image or in the previous file is in another ' +
  'language, translate or describe it in English instead of copying it.';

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

// Server-sent events: the browser page subscribes to /events so it can act
// on things that happen server-side. Used to run the robot's printer FROM
// THE BROWSER (piRequest.js reuses its requestPrint for this) every time
// knowledge.md is renewed in the background — the server only announces the
// renewal, the browser does the printing. Defined after the CORS middleware
// so the stream also works when the page is served from another dev server.
const sseClients = new Set();

app.get('/events', function(req, res) {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    'Connection': 'keep-alive',
  });
  res.flushHeaders();
  res.write(': connected\n\n');
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

// Push a named event with a JSON payload to every connected browser page.
function sseBroadcast(event, data) {
  const payload = 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
  sseClients.forEach(function(res) {
    try { res.write(payload); } catch (e) { sseClients.delete(res); }
  });
}

// Keep idle event streams alive (some clients close quiet connections);
// comment lines (': ...') are ignored by EventSource but reset idle timers.
setInterval(function() {
  sseClients.forEach(function(res) {
    try { res.write(': ping\n\n'); } catch (e) { sseClients.delete(res); }
  });
}, 30000);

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

// Reasoning models sometimes leak their inner monologue into the text
// content (e.g.  reasoning ...  reasoning). That thinking must never
// reach the reply — strip complete blocks and any unclosed trailing block.
function stripThinking(text) {
  return text
    .replace(/<think(?:ing)?[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, '')
    .replace(/<think(?:ing)?[^>]*>[\s\S]*$/i, '')
    .trim();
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
    ? withText[0].content
        .filter((p) => p.type === 'text')
        .map((p) => stripThinking(p.text))
        .filter((t) => t.trim())
        .join('\n')
        .trim()
    : '';
}

// Models like to wrap file output in ``` fences; those must not end up in the
// saved file. Only strips when the WHOLE reply is a single fenced block.
function stripFences(text) {
  const m = text.match(/^```[a-zA-Z0-9]*\n([\s\S]*?)\n?```\s*$/);
  return m ? m[1] : text;
}

// Line-based "track changes" diff between the previous version and the
// renewed one. Unchanged lines pass through untouched. A line that is new or
// adjusted gets a "+ " prefix; the old version of an adjusted line is kept
// right above it with a "- " prefix. When the old line is blank, only the
// "+" line is written (a bare "-" for an empty line would be noise; the same
// applies to a blank new line).
function markChanges(prevText, nextText) {
  const norm = (t) => t.replace(/\s+$/, '').split('\n').map((l) => l.replace(/\s+$/, ''));
  const a = norm(prevText);
  const b = norm(nextText);
  const n = a.length;
  const m = b.length;

  // Longest-common-subsequence table over whole lines.
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  // Walk the table into a same/del/add op list.
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      ops.push({ t: 'same', line: b[j] });
      i++; j++;
    } else if (j >= m || (i < n && dp[i + 1][j] >= dp[i][j + 1])) {
      ops.push({ t: 'del', line: a[i] });
      i++;
    } else {
      ops.push({ t: 'add', line: b[j] });
      j++;
    }
  }

  // Emit: a change block (consecutive del/add ops) pairs each old line with
  // its replacement; leftover old lines are pure removals, leftover new lines
  // pure additions. Blank lines never get a marker.
  const out = [];
  let k = 0;
  while (k < ops.length) {
    if (ops[k].t === 'same') {
      out.push(ops[k].line);
      k++;
      continue;
    }
    const dels = [];
    const adds = [];
    while (k < ops.length && ops[k].t !== 'same') {
      (ops[k].t === 'del' ? dels : adds).push(ops[k].line);
      k++;
    }
    const pairs = Math.min(dels.length, adds.length);
    for (let p = 0; p < pairs; p++) {
      if (dels[p].trim()) out.push('- ' + dels[p]);
      if (adds[p].trim()) out.push('+ ' + adds[p]);
    }
    for (let p = pairs; p < dels.length; p++) if (dels[p].trim()) out.push('- ' + dels[p]);
    for (let p = pairs; p < adds.length; p++) if (adds[p].trim()) out.push('+ ' + adds[p]);
  }
  return out.join('\n') + '\n';
}

// The model sometimes merges content into a heading or label line (e.g.
// "### **Scene:** the office...") or drops a label's "·" prefix. Those lines
// are part of the file's fixed skeleton, so repair them: restore the
// previous version's exact text and move any merged content onto its own
// "·" line directly below. Fires only on exact/prefix matches against the
// previous version, so genuine rewrites of content lines pass through.
function repairStructureLines(prevLines, nextLines) {
  // Labels may be bare ("**Center, close to my eye:**") or carry a "·" prefix;
  // both are skeleton lines. "canon" holds the previous version's exact forms.
  const isLabel = (l) => l.endsWith(':') && (l.startsWith('**') || l.startsWith('· **'));
  const canon = prevLines
    .map((l) => l.trim())
    .filter((l) => l && (l.startsWith('###') || isLabel(l)));
  const toBare = (l) => (l.startsWith('· ') ? l.slice(2) : l);
  const bare = canon.map(toBare);
  const fromBare = (b) => canon.find((l) => toBare(l) === b) || b;
  const out = [];
  for (const raw of nextLines) {
    const t = raw.trim();
    const tb = toBare(t);
    // Exact skeleton line (with or without a "·" prefix): restore the
    // previous version's exact text.
    if (canon.some((l) => l === t) || bare.some((l) => tb === l)) {
      out.push(fromBare(tb));
      continue;
    }
    // Skeleton line with content merged in: split the content off.
    const hit = bare.find((l) => tb.startsWith(l) && /\s/.test(tb[l.length] || ''));
    if (hit) {
      const rest = tb.slice(hit.length).trim();
      out.push(fromBare(hit));
      if (rest) out.push('· ' + rest);
      continue;
    }
    // A "**...:** content" line is a label with content merged in even when
    // the model reworded the label — split it the same way.
    const merged = tb.match(/^(\*\*[^*]+:\*\*)\s+(.+)$/);
    if (merged) {
      out.push(fromBare(merged[1]));
      out.push('· ' + merged[2]);
      continue;
    }
    out.push(raw);
  }
  return out;
}

// Over-budget trim for the clean working copy: blank lines go first (they
// carry no knowledge), then "·" content lines from the top — scene and
// environment text is re-observed from every new frame, so the topmost
// content is the cheapest to forget. Skeleton lines (###, labels, title
// block) are never dropped.
function trimClean(lines, cap) {
  const out = lines.slice();
  let dropped = 0;
  while (out.length > cap) {
    let idx = out.findIndex((l) => !l.trim());
    if (idx === -1) {
      idx = out.findIndex((l) => {
        const t = l.trim();
        return t.startsWith('· ') && !t.endsWith(':');
      });
    }
    if (idx === -1) break; // nothing left to drop without breaking the skeleton
    out.splice(idx, 1);
    dropped++;
  }
  return { lines: out, dropped };
}

// Hard-cap trim for the saved marked file: blank lines go first (no
// knowledge in them), then "-" lines (they only show the previous version's
// text; the "+" lines holding the current state stay), then, if still over,
// content lines from the top.
function trimMarked(lines, cap) {
  const out = lines.slice();
  while (out.length > cap) {
    const idx = out.findIndex((l) => !l.trim());
    if (idx === -1) break;
    out.splice(idx, 1);
  }
  while (out.length > cap) {
    const idx = out.findIndex((l) => l.startsWith('- '));
    if (idx === -1) break;
    out.splice(idx, 1);
  }
  while (out.length > cap) {
    const idx = out.findIndex((l) => l.startsWith('· ') || l.startsWith('+ ·'));
    if (idx === -1) break;
    out.splice(idx, 1);
  }
  return out;
}

// One knowledge-base update cycle: take the latest marker-free knowledge
// (kbClean), ask the model to renew it in place given the new frame, then
// diff the renewed text against the previous version and write the marked
// result to knowledge.md. A promise-chain lock serializes updates so
// overlapping requests can't interleave read-modify-write cycles.
let kbChain = Promise.resolve();
let kbClean = ''; // latest knowledge content without change markers
let kbRunning = false; // a renewal is in flight — new frames skip until it finishes
function updateKnowledge(filePath) {
  // Backpressure for the shared opencode service: a renewal can take a
  // minute or more, and with scenario 2 firing every 10s the renewals would
  // pile up and queue into timeouts. At most ONE renewal runs at a time;
  // frames that arrive while it runs are simply skipped — the next tick
  // picks the work back up.
  if (kbRunning) {
    console.log('POST /ai — knowledge: a renewal is still running, skipping this frame');
    return Promise.resolve(null);
  }
  kbRunning = true;
  const run = kbChain.then(async function() {
    const previous = kbClean;

    // One renewal attempt: build the prompt, ask the model, salvage what it
    // returns, and validate. Throws on anything unfixable so the caller can
    // retry once with a sharper reminder.
    const attempt = async function(nudge) {
      const prompt =
        KB_PROMPT +
        '\n\n--- CURRENT CONTENTS OF THE MD FILE (' + previous.split('\n').length +
        ' lines, cap ' + KB_CLEAN_MAX_LINES + ') — renew them in place based on the attached image ---\n' +
        (previous.trim() || '(the file is empty — this is your very first observation; start it)') +
        '\n--- END OF CURRENT CONTENTS ---\n\n' +
        'Renewal rules:\n' +
        '1. Keep the file\'s overall layout and every line that starts with "###" exactly ' +
        'as it is — same headings, same order, nothing added or removed. Never write ' +
        'content on the same line as a "###" heading.\n' +
        '2. Label lines (like "**Center, close to my eye:**") stay exactly as they are ' +
        'too. Never write content on the same line as a heading or a label — always put ' +
        'the content on a NEW line directly below it, including when filling the file in ' +
        'for the very first time.\n' +
        '3. Start every content line with "· " (a middle dot and a space). Never start a ' +
        'content line with "-" or with a number like "1.".\n' +
        '4. Rewrite the content under each heading directly — do not create new entries, ' +
        'new sections, or new paragraphs that pile up below the existing ones. Keep the ' +
        'description of what you see SHORT: the Scene, Environment and Humans observed ' +
        'sections get at most ONE brief content line each. Make "What I learn about being ' +
        'a human here" the LONGEST section — several content lines about what the way the ' +
        'humans behave here teaches you (habits, moods, interactions, how to engage, how ' +
        'to behave). Behavior notes stay concrete but brief.\n' +
        '5. Keep every line that does not need to change exactly as it is, word for word.\n' +
        '6. Do NOT add any "+" or "-" change markers yourself; the system tracks changes ' +
        'between versions automatically.\n' +
        '7. The file must stay SHORT: never more than ' + KB_CLEAN_MAX_LINES + ' lines in total. ' +
        'If the renewed file would exceed that, condense — merge or shorten content lines ' +
        'instead of adding new ones. Never save space by dropping or rewording the "###" ' +
        'or label lines.\n' +
        '8. Write ONLY in English — every line of the file, including the title and the quote ' +
        'block at the top. If the previous file or anything in the image is written in another ' +
        'language, translate it into English; never write in any other language.\n' +
        'Return ONLY the complete renewed markdown file content — no commentary, no code fences.' +
        nudge;

      const reply = await askAI(filePath, prompt, 90000);
      if (!reply.trim()) throw new Error('reply was empty');

      const raw = stripFences(reply).replace(/\s+$/, '');
      const prevLines = previous.split('\n');

      // Some replies arrive as a diff the model wrote itself ("+ "/"- " line
      // markers). Content lines never start with those, so salvage: keep the
      // "+" side (the new text) and drop the "-" side (old text) — but only
      // when "+" lines exist; lone "-" lines are stray bullets that the dots
      // step below converts to "·".
      const rawLines = raw.split('\n');
      const hasPlus = rawLines.some((l) => l.startsWith('+ '));
      const salvaged = rawLines
        .filter((l) => !(hasPlus && l.startsWith('- ')))
        .map((l) => (l.startsWith('+ ') ? l.slice(2) : l))
        .join('\n');

      // Content lines must start with "·", never "-", a number, or nothing at
      // all. Fix any slip, but only below the first "###" line — the title and
      // quote block at the top of the file must pass through untouched. Bold
      // label lines ("**Center, close to my eye:**") are skeleton, not content,
      // so they are left for the repair step instead of being prefixed. Stray
      // "---" separators below the title block are dropped.
      let pastFirstHeading = false;
      // A bare label line — bold text ending in ":" and nothing else (e.g.
      // "**Center, close to my eye:**") — is skeleton, not content.
      const LABEL_RE = /^\*\*[^*]+:\*\*\s*$/;
      const dots = salvaged.split('\n').map((l) => {
        if (l.startsWith('###')) pastFirstHeading = true;
        if (!pastFirstHeading) return l;
        const t = l.trim();
        if (!t || t === '---') return '';
        if (t.startsWith('###') || LABEL_RE.test(t)) return l;
        if (t.startsWith('·')) return t;
        return '· ' + t.replace(/^- |^\d+[.)]\s*|^#+\s*/, '');
      });

      // Repair heading/label lines the model merged content into or re-formatted.
      const split = repairStructureLines(prevLines, dots);

      // Headings are the fixed skeleton. If the model kept the same number of
      // headings but reworded or re-formatted them (e.g. dropped the bold
      // markers), restore the previous text at the same position. A different
      // heading COUNT breaks the structure — unfixable here, so reject (the
      // caller retries once).
      const normHead = (l) => l.replace(/\s+/g, ' ').trim();
      const prevHeadings = prevLines.map(normHead).filter((l) => l.startsWith('###'));
      if (prevHeadings.length) {
        const headingAt = [];
        split.forEach((l, i) => { if (normHead(l).startsWith('###')) headingAt.push(i); });
        if (headingAt.length !== prevHeadings.length) {
          throw new Error('renewed file has ' + headingAt.length + ' "###" headings, expected ' +
            prevHeadings.length);
        }
        headingAt.forEach((lineIdx, idx) => {
          if (normHead(split[lineIdx]) !== prevHeadings[idx]) split[lineIdx] = prevHeadings[idx];
        });
      }

      // Line budget: the clean copy the model renews must stay within
      // KB_CLEAN_MAX_LINES so the marked file can stay within KB_MAX_LINES.
      const fit = trimClean(split, KB_CLEAN_MAX_LINES);
      if (fit.dropped) {
        console.warn('POST /ai — knowledge: trimmed ' + fit.dropped + ' content line(s) ' +
          'to keep the working copy within ' + KB_CLEAN_MAX_LINES + ' lines');
      }
      return fit.lines.join('\n');
    };

    let clean;
    try {
      clean = await attempt('');
    } catch (firstErr) {
      if (/timed out/i.test(firstErr.message)) {
        // A timeout means the model/service was too slow or busy — retrying
        // would just queue another long session behind an overloaded service,
        // so only genuine reply problems get the one retry.
        throw firstErr;
      }
      console.warn('POST /ai — knowledge: renewal rejected (' + firstErr.message + '); retrying once');
      clean = await attempt('\n\nYour previous reply was rejected: ' + firstErr.message +
        '. Follow the rules EXACTLY this time — same "###" lines, "· "-prefixed content, no markers.');
    }

    const marked = markChanges(previous, clean);

    // Hard cap on the saved file: if the change markers pushed it past
    // KB_MAX_LINES, drop "-" lines first (previous-version text only — the
    // "+" lines holding the current state stay), then content lines.
    const markedLines = marked.replace(/\n$/, '').split('\n');
    const saved = trimMarked(markedLines, KB_MAX_LINES);
    if (saved.length !== markedLines.length) {
      console.warn('POST /ai — knowledge: trimmed ' + (markedLines.length - saved.length) +
        ' line(s) to keep knowledge.md within ' + KB_MAX_LINES + ' lines');
    }

    kbClean = clean;
    fs.writeFileSync(KB_PATH, saved.join('\n') + '\n');
    return saved.join('\n') + '\n';
  });
  kbChain = run.catch(function() {}); // keep the chain alive after failures
  run.then(function() { kbRunning = false; }, function() { kbRunning = false; });
  return run;
}

// POST /ai — the browser sends a webcam frame (JPEG data URL) + prompt;
// the server runs TWO outputs in parallel:
//   1. a fresh description of the frame (returned as `reply`, shown on the page)
//   2. a renewal of the growing knowledge base (saved to knowledge.md, then
//      announced over /events so the BROWSER prints it on the Pi's printer)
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
    // The browser only needs the description — reply as soon as it is ready.
    // The knowledge renewal is slow (a busy/queued model can take minutes and
    // hit its timeout), so it runs in the BACKGROUND: it still saves
    // knowledge.md and prints it on the Pi, but it never holds the reply.
    // Holding it used to freeze the browser's request for minutes, which
    // stalled the scenario-2 cadence entirely.
    let descRes;
    try {
      descRes = {
        status: 'fulfilled',
        value: await askAI(file, prompt || 'You are a person looking at your surroundings with one eye. Describe what you see right now, in first person ("I see ..."), briefly, as spoken sentences, sprinkled with natural interjections like "Hm", "Oh" or "Wait". Never mention a camera, webcam, frame, photo or image.'),
      };
    } catch (e) {
      descRes = { status: 'rejected', reason: e };
    }

    // Knowledge renewal in the background — serialized, and skipped entirely
    // when one is already running (see updateKnowledge). A null result means
    // "skipped this frame". On success the renewal is broadcast to the
    // browser over /events, and the BROWSER prints it on the Pi's printer
    // (piRequest.js — requestPrint). Nothing is printed if no page is open.
    updateKnowledge(file).then(function(knowledge) {
      if (knowledge === null) return;
      console.log('POST /ai — knowledge.md renewed in background (' +
        knowledge.replace(/\n$/, '').split('\n').length + ' lines) — announcing to browser for printing');
      sseBroadcast('knowledge', { text: knowledge });
    }, function(err) {
      console.warn('POST /ai — knowledge renewal failed: ' + err.message);
    });

    const reply = descRes.status === 'fulfilled' ? descRes.value : '';
    if (descRes.status === 'fulfilled') {
      console.log(`POST /ai — reply: "${reply.slice(0, 80)}${reply.length > 80 ? '...' : ''}"`);
    } else {
      console.warn('POST /ai — describe failed: ' + descRes.reason.message);
    }

    if (!clientGone) {
      if (descRes.status === 'rejected') {
        res.status(500).json({ error: 'describe: ' + descRes.reason.message });
      } else {
        // Same {reply} shape as before (the browser reads reply/error).
        res.json({ reply });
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
// to the default template (knowledge-default.md), discarding the previous
// run's accumulated knowledge. kbClean starts as the same template so the
// first renewal is diffed against it.
try {
  const template = fs.existsSync(KB_DEFAULT_PATH) ? fs.readFileSync(KB_DEFAULT_PATH, 'utf8') : '';
  fs.writeFileSync(KB_PATH, template);
  kbClean = template.replace(/\s+$/, '');
  console.log('Knowledge base reset from knowledge-default.md (knowledge.md)');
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
