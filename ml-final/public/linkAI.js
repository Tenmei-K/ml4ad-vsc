// linkAI.js — browser-side bridge: capture the webcam frame, send it to the
// server, and get the AI's reply back. Runs in the browser, so NO require/process.

let aiReply = "";
let aiReplyId = 0; // bumped every time a fresh reply arrives (even identical text)
let aiThinking = false;
let speechActive = false; // true while the TTS model runs or audio plays — detectHuman.js widens its grace period during this

let currentAIRequest = null;   // AbortController of the request in flight
let aiRequestCancelled = false; // true when it was cancelled on purpose (not spoken as an error)

let conversationHistory = []; // what the robot already said in the current conversation (cleared by endEngagement)

let synthesizer;
let synthReady = null; // promise that resolves once the TTS model is loaded

// The TTS must read only the conversation itself. Defensive cleanup for
// whatever still slips past the prompt and server-side filters: leaked
// reasoning blocks, markdown emphasis/heading noise, and quote marks.
function cleanForSpeech(text) {
  return text
    .replace(/<think(?:ing)?[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, "")
    .replace(/<think(?:ing)?[^>]*>[\s\S]*$/i, "")
    .replace(/[>*_`#]+/g, "")
    .replace(/["“”]/g, "")
    .replace(/\s*\n+\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}


// Called from sketch.js — by the scenario logic (OBSERVE_PROMPT while nobody
// is engaged, CONVERSATION_PROMPT while talking to a person) and by
// mousePressed for manual testing. Defaults to the observation prompt.
async function sendtoAI(prompt = OBSERVE_PROMPT) {
  if (aiThinking) return; // ignore clicks while a request is in flight
  aiThinking = true;
  aiReply = "";

  const controller = new AbortController();
  currentAIRequest = controller;
  const timeoutSignal = AbortSignal.timeout(180000); // give up after 3 minutes
  const signal = typeof AbortSignal.any === "function"
    ? AbortSignal.any([controller.signal, timeoutSignal])
    : timeoutSignal;

  // Grab the current canvas (the webcam feed is drawn onto it) and
  // downscale to 640px wide so the upload is small and fast.
  const frame = get();
  const small = createGraphics(640, round(640 * frame.height / frame.width));
  small.image(frame, 0, 0, small.width, small.height);
  const dataURL = small.canvas.toDataURL("image/jpeg", 0.8);

  try {
    // If the page is served from a different dev server (e.g. VS Code Live
    // Server on :5500), the API lives on the Express server at :3001.
    const API_BASE = location.port === "3001" ? "" : "http://localhost:3001";

    // While talking to a person (scenario 1), give the model what it already
    // said so each turn CONTINUES the conversation instead of starting it
    // over with the same opener.
    let fullPrompt = prompt;
    if (engaged && conversationHistory.length) {
      fullPrompt +=
        "\n\nThis is an ONGOING conversation with the same person, who is still standing in front of you. " +
        "Lines you already said out loud, oldest first:\n" +
        conversationHistory.map((l, i) => (i + 1) + ". " + l).join("\n") +
        "\nContinue the conversation naturally based on what you see now: react to them, " +
        "build on what you said before, do not repeat earlier lines, and do not greet them again. " +
        "Keep reacting like a person with spoken interjections — \"Oh\", \"Hm\", \"Wait\", \"Really?\", \"Huh\" — so every turn sounds genuinely engaged, " +
        "and keep speaking as a person, face to face — never mention a camera, webcam, frame, image, or that you are an AI.";
    }

    const res = await fetch(API_BASE + "/ai", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        image: dataURL,
        prompt: fullPrompt,
      }),
      signal: signal,
    });

    // Read as text first so a bad/empty response produces a useful message
    // instead of a cryptic "Unexpected end of JSON input".
    // (Named rawText — a local `text` would shadow p5's global text() function.)
    const rawText = await res.text();
    let data;
    try {
      data = JSON.parse(rawText);
    } catch (e) {
      throw new Error(
        `Bad server response (HTTP ${res.status}): ${rawText.slice(0, 120) || "(empty body)"}`
      );
    }

    aiReply = cleanForSpeech(data.reply || data.error || "(no reply)");
    // Surface knowledge-base failures in the console (e.g. "knowledge: ...")
    // without polluting the spoken audio — errors are for the operator, not
    // for the person the robot is talking to.
    if (data.errors && data.errors.length) {
      console.warn("AI errors:", data.errors.join(" | "));
    }
    console.log("AI:", aiReply);

    // Remember what was said so the next turn can continue the conversation
    // (only real replies, not errors; capped to keep the prompt small).
    if (engaged && data.reply) {
      conversationHistory.push(aiReply);
      if (conversationHistory.length > 6) conversationHistory.shift();
    }
  } catch (e) {
    if (aiRequestCancelled) {
      // Cancelled on purpose (a person engaged mid-observation) — the reply
      // is unwanted, so leave aiReply empty instead of speaking an error.
      console.warn("AI request cancelled — handing the robot over to the conversation");
      aiReply = "";
    } else {
      aiReply = "Error: " + e.message;
      console.error(e);
    }
  } finally {
    aiThinking = false;
    currentAIRequest = null;
    aiRequestCancelled = false;
  }

  aiReplyId++; // even an identical text must be spoken once more
}

// Abort the in-flight AI request — used when a person engages and the robot
// must free up immediately instead of finishing an observation first. The
// discarded reply is never spoken. (The server still finishes its knowledge
// renewal in the background; only the reply to the browser is dropped.)
function cancelAIRequest() {
  if (currentAIRequest) {
    aiRequestCancelled = true;
    currentAIRequest.abort();
  }
}

// Loads the TTS model once. Later calls return the same promise, so
// repeated mouse presses never trigger a second download.
function loadSynthesizer() {
  if (synthReady) return synthReady;
  synthReady = (async () => {
    let tf = await import(
      "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4"
    );

    synthesizer = await tf.pipeline(
      "text-to-speech",
      "onnx-community/Supertonic-TTS-ONNX"
    );

    console.log("Synthesizer Loaded!");
  })();
  return synthReady;
}

let lastSpokenId = -1;

function readAIReply() {
  // draw() runs this every frame — only speak a reply the first time it
  // appears (tracked by id, so an identical text still gets spoken once),
  // never again on the following frames. The robot's voice is the Pi's
  // speaker (speakOnPi in piRequest.js); when the line finishes there — or
  // via the browser-voice fallback — speechEnded() fires and drives the
  // scenario-1 loop.
  if (aiReply && aiReplyId !== lastSpokenId) {
    lastSpokenId = aiReplyId;
    speakOnPi(aiReply, speechEnded);
  }
}

// Wraps a callback so it can only fire once, whether playback ends normally
// or has to be treated as finished because play() failed.
function once(fn) {
  let done = false;
  return function() {
    if (done) return;
    done = true;
    fn();
  };
}

async function synthesizeSpeech(input, onend) {
  // for other voices, see e.g. https://huggingface.co/onnx-community/Supertonic-TTS-ONNX/tree/main/voices

  if (!synthReady) {
    // model never requested — still fire onend (delayed) so the
    // scenario-1 conversation loop doesn't hang
    if (onend) setTimeout(once(onend), 2000);
    return;
  }

  // From here on (model download, synthesis, playback) the page may stall
  // pose detection for stretches — speechActive keeps detectHuman.js from
  // mistaking that for the person leaving.
  speechActive = true;
  try {
    await synthReady; // wait for the model if it is still downloading
  } catch (e) {
    speechActive = false;
    console.error("TTS model failed to load:", e);
    if (onend) setTimeout(once(onend), 2000);
    return;
  }

  try {
    let output = await synthesizer(input, {
      speaker_embeddings:
        "https://huggingface.co/onnx-community/Supertonic-TTS-ONNX/resolve/main/voices/M3.bin",
      speed: 1, // try 0.8 ...
    });
    console.log(output);
    let blob = await output.toBlob();
    let player = new Audio(URL.createObjectURL(blob));
    // fires exactly once, whether playback ends normally or has to be
    // treated as finished because play() failed
    const finish = once(function() {
      speechActive = false;
      if (onend) onend();
    });
    player.onended = finish;
    // if playback is blocked (e.g. autoplay policy) or fails, don't leave
    // the loop hanging — treat it as finished after a short delay
    const p = player.play();
    if (p && p.catch) p.catch((e) => {
      console.error("Playback failed:", e);
      setTimeout(finish, 2000);
    });
  } catch (e) {
    speechActive = false;
    console.error("Speech synthesis failed:", e);
    if (onend) setTimeout(once(onend), 2000);
  }
}

