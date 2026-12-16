// The latest frame from the Raspberry Pi camera (p5.Image), drawn on the
// canvas by sketch.js and replaced ~2x per second by piCameraLoop().
let piFrame = null;
let piAddress = "10.209.67.151";

// The Pi serves a fresh capture at /camera.jpg on every request, with CORS
// headers and no-store — so p5's fetch-based loadImage can read it directly
// while the canvas stays readable for the AI image upload in linkAI.js.
//
// The Pi's capture fails intermittently: it can answer HTTP 200 with an
// EMPTY body when its camera is busy (~1 request in 3 at the moment), so a
// failed fetch is retried once after a short pause before giving up.
async function updateImage() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      piFrame = await loadImage("http://" + piAddress + ":3000/camera.jpg");
      return;
    } catch (e) {
      if (attempt === 0) {
        await new Promise(function(resolve) { setTimeout(resolve, 300); });
      } else {
        console.warn("Could not fetch a Pi camera frame:", e);
        // keep showing the last successful frame
      }
    }
  }
}

// Print text on the Pi's thermal printer (POST /print on the Pi's server).
// The robot's renewed knowledge.md is printed through here (see the /events
// listener below). Calling it with no argument prints the classic HAL line.
function requestPrint(text) {
  return fetch("http://" + piAddress + ":3000/print", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      text: text || "Just what do you think you're doing, Dave?",
    }),
  });
}

// The server pushes a 'knowledge' event over /events every time the
// knowledge base is renewed in the background — the BROWSER then runs the
// print: the renewed markdown goes to the Pi's thermal printer through
// requestPrint above. EventSource reconnects on its own if the server
// restarts, so the listener survives across runs.
let eventsSource = null;

function listenForKnowledgePrints() {
  if (eventsSource) return; // already listening
  const API_BASE = location.port === "3001" ? "" : "http://localhost:3001";
  eventsSource = new EventSource(API_BASE + "/events");
  eventsSource.addEventListener("knowledge", function(e) {
    const data = JSON.parse(e.data);
    console.log("Printing renewed knowledge.md (" + data.text.length + " chars) on the Pi");
    requestPrint(data.text);
  });
  eventsSource.onerror = function() {
    console.warn("Event stream to the server dropped — it will reconnect automatically");
  };
}

// Rough spoken-duration estimate, used only if the Pi's /say ever returns
// before the audio finishes: measured ~4.8s for a 5-word line (startup plus
// ~0.7s per word).
function estimateSpeechMs(text) {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return 1500 + words * 700;
}

// Speak a line through the Raspberry Pi's audio output (POST /say on the
// Pi's little server). This is the robot's voice; onend fires exactly once,
// when the line has very likely finished playing:
//   - the Pi's /say replies only AFTER playback ends (measured), so the
//     reply itself marks the end of the line;
//   - if a future Pi returned early, the remaining estimated speaking time
//     is waited out instead, keeping the conversation loop paced.
// If the Pi can't be reached at all, falls back to the browser TTS voice so
// the robot stays vocal.
async function speakOnPi(text, onend) {
  const fire = once(function() {
    speechActive = false;
    if (onend) onend();
  });
  speechActive = true; // a busy robot must not look like the person leaving
  const startedAt = millis();
  try {
    const res = await fetch("http://" + piAddress + ":3000/say", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: text }),
      signal: AbortSignal.timeout(180000),
    });
    if (!res.ok) throw new Error("Pi /say returned HTTP " + res.status);
    const elapsed = millis() - startedAt;
    const remaining = max(0, estimateSpeechMs(text) - elapsed);
    setTimeout(fire, remaining + 300);
  } catch (e) {
    console.warn("Pi speech unavailable, falling back to the browser voice:", e);
    speechActive = false;
    synthesizeSpeech(text, onend);
  }
}
