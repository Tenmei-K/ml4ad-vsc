// linkAI.js — browser-side bridge: capture the webcam frame, send it to the
// server, and get the AI's reply back. Runs in the browser, so NO require/process.

let aiReply = "";
let aiThinking = false;

// Called from sketch.js mousePressed()
async function sendtoAI() {
  if (aiThinking) return; // ignore clicks while a request is in flight
  aiThinking = true;
  aiReply = "";

  // Grab the current canvas (the webcam feed is drawn onto it) and
  // downscale to 640px wide so the upload is small and fast.
  const frame = get();
  const small = createGraphics(640, round(640 * frame.height / frame.width));
  small.image(frame, 0, 0, small.width, small.height);
  const dataURL = small.canvas.toDataURL("image/jpeg", 0.8);

  try {
    // If the page is served from a different dev server (e.g. VS Code Live
    // Server on :5500), the API lives on the Express server at :3000.
    const API_BASE = location.port === "3000" ? "" : "http://localhost:3001";
    const res = await fetch(API_BASE + "/ai", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        image: dataURL,
        prompt: "Describe what you see in this webcam frame. Be brief (2-3 sentences).",
      }),
      signal: AbortSignal.timeout(180000), // give up after 3 minutes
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

    aiReply = data.reply || data.error || "(no reply)";
    console.log("AI:", aiReply);
  } catch (e) {
    aiReply = "Error: " + e.message;
    console.error(e);
  }

  aiThinking = false;
}

// Call this from sketch.js draw() to show the reply on screen
function drawAIReply() {
  if (aiThinking) {
    push();
    noStroke();
    fill(255);
    textSize(16);
    text("Asking AI...", 20, 24);
    pop();
    return;
  }
  if (aiReply) {
    push();
    noStroke();
    fill(255, 248);
    rect(10, 10, min(width - 20, 460), 40);
    fill(0);
    textAlign(LEFT, TOP);
    textSize(14);
    text(aiReply, 20, 20, min(width - 40, 440));
    pop();
  }
}
