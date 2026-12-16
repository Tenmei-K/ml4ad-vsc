let bodyPose;
let poses = [];
let pose;
let poseModelFailed = null; // set while the pose model cannot load — shown in the HUD
let detectError = null;     // last detection failure — shown in the HUD
let detectWarnedAt = 0;     // last time a detection error was logged (rate limit)

// let synthesizer;

// ---------------------------------------------------------------------------
// Interaction scenarios
//
// The robot's eye is the Raspberry Pi camera, not a local webcam: a loop
// pulls the latest frame from the Pi (updateImage() in piRequest.js), shows
// it on the canvas, and runs single-shot pose detection on each new frame.
// The Pi serves fresh captures at :3000/camera.jpg with CORS headers, so the
// fetch-based loadImage keeps the canvas readable for the AI image upload.
//
// Scenario 1: the SAME person stands in front of the camera for > 3 seconds
//   -> start a conversation. Every time the spoken audio ends, ask the AI
//   again (conversation prompt), until that person leaves the frame.
// Scenario 2: nobody stopping in front of the camera
//   -> post observations of the environment 5 seconds after the robot is free.
// ---------------------------------------------------------------------------
const PRESENCE_THRESHOLD_MS = 3000; // standing this long starts scenario 1
const PERSON_LOST_GRACE_MS = 4000;  // detection dropouts shorter than this don't count as
                                    // "left" — still frames arrive only 1-2x per second, so two
                                    // missed detections in a row (~3s) happen to anyone
const SAME_PERSON_MAX_DIST = 350;   // px the nose may jump between frames and still be the same
                                    // person — canvas px are ~2.3x the Pi image's pixels, so leaning
                                    // in to talk must not read as "someone else appeared"
const FREE_DELAY_MS = 15000;        // after the robot frees up (request done, speech over),
                                    // wait this long before posting the next observation
const FRAME_INTERVAL_MS = 500;      // pull a fresh frame from the Pi about twice a second

// Both replies are spoken aloud by the TTS, so they must contain ONLY the
// words the robot says — spoken as a person, never describing "the webcam
// shows ...". The robot sees with its own eye and talks face to face.
const OBSERVE_PROMPT =
  "You are a robot with one eye, learning how to behave like a human through observation, looking around at your surroundings. Describe what you see right now " +
  "in first person, as spoken sentences (2-3 sentences, brief). Sound like a person thinking out loud: " +
  "sprinkle in natural spoken interjections — \"Hm\", \"Oh\", \"Wait\", \"Huh\", \"Well\" — at least one per reply where it fits. " +
  "You can guess the environment you are in, but do not assume or guess the behavior patterns of people in this environment. " +
  "For example, you can by describing your surrounding, you can reach the conclusion that you may be in an airport or a studio, but do not make assumptions, or simply do not mention how people should behave or what people will do in this environment if you do not see them doing so exactly. " +
  "If you see humans in this environment, make sure to analyze how they behave in this environment. After doing so, say some extended thoughts about them, for example, which of these you have seen before, which of these you haven't. " + 
  "Never mention a camera, webcam, video, frame, photo, image or screen — you are seeing this with your own eye. " +
  "Reply with only the spoken observation itself — no headings, no labels, no markdown. You may have commentary about your own thinking.";
const CONVERSATION_PROMPT =
  "You are a robot with one eye, learning how to behave like a human through observation. Someone is standing right in front of you — you can see them, but you cannot hear them. " +
  "Read their mood from how they look and move, silently — do NOT write that read down. " +
  "Reply with ONLY the exact words you would say out loud to them, speaking as a human would face to face: " +
  "plain spoken sentences in first person, natural and direct. " +
  "React the way a person does face to face, with spoken interjections — \"Oh!\", \"Hm\", \"Wait\", \"Huh\", \"Wow\", \"Really?\" — at least one per reply. " +
  "You could ask the human about whether how they behave is how you should behave as a human, or exprss thoughts on how you feel about mimicing them." + 
  "Never mention a camera, webcam, video, frame, photo or image, and never say you are an AI or a robot. " +
  "No headings, no labels, no markdown, no stage directions, and no commentary about what you are doing.";


async function setup() {
  let canvas = createCanvas(windowWidth, windowHeight);
  canvas.parent("p5-canvas-container");
  imageMode(CORNER);

  // ml5.bodyPose() returns the instance immediately — the model itself loads
  // asynchronously, so loadPoseModel() waits for .ready with a FALLBACK
  // CHAIN and keeps retrying until one source works. Until then
  // detectOnFrame just skips, and the HUD shows what is wrong.
  loadPoseModel();

  background(0);

  // The robot's voice is the Pi's speaker (speakOnPi); the browser TTS model
  // is still loaded here as a fallback for when the Pi is unreachable.
  // (One click is still needed per page load to unlock browser audio.)
  loadSynthesizer();
  piCameraLoop();
  listenForKnowledgePrints(); // print renewed knowledge.md when the server announces it
}

// Endless cycle: pull the latest frame from the Pi, run pose detection on
// that one still, wait, repeat. Strictly sequential on purpose — at most one
// fetch and one detection in flight, so a slow Pi capture never stacks up.
async function piCameraLoop() {
  try {
    await updateImage();   // fetch the latest frame (piRequest.js)
    await detectOnFrame(); // poses for that frame
  } catch (e) {
    console.warn("Pi camera cycle failed:", e);
  }
  setTimeout(piCameraLoop, FRAME_INTERVAL_MS);
}

// Load the pose model with a fallback chain: MoveNet (the ml5 default — its
// weights come from tfhub/kaggle, unreachable on some networks) first, then
// the SAME detect API on the MediaPipe runtime (weights from jsdelivr,
// reachable where Google hosts are not). Each attempt races a 20s timeout
// because blocked hosts tend to hang rather than fail fast. Retries every
// 15s until one source works; the failure reason is shown in the HUD.
async function loadPoseModel() {
  if (bodyPose) return;
  const configs = [
    { flipped: true },
    { flipped: true, runtime: "mediapipe", modelType: "lite" },
  ];
  for (let i = 0; i < configs.length && !bodyPose; i++) {
    try {
      console.log("Loading pose model (source " + (i + 1) + "/" + configs.length + ")...");
      // With p5 2.x, ml5 replaces bodyPose with a promisified wrapper whose
      // promise resolves to the fully-loaded instance (the .ready waiting is
      // already handled inside ml5 — accessing `.ready` on the promise is
      // always undefined). Awaiting the call result is also correct for
      // p5 1.x, where the factory returns the instance directly.
      const instance = await new Promise(function(resolve, reject) {
        const timer = setTimeout(function() {
          reject(new Error("timed out after 20s"));
        }, 20000);
        ml5.bodyPose(configs[i]).then(
          function(model) { clearTimeout(timer); resolve(model); },
          function(err) { clearTimeout(timer); reject(err); }
        );
      });
      bodyPose = instance;
      poseModelFailed = null;
      detectError = null;
      console.log("Pose model loaded ✓");
    } catch (e) {
      poseModelFailed = "source " + (i + 1) + ": " + e.message;
      console.error("Pose model source " + (i + 1) + " failed:", e.message);
    }
  }
  if (!bodyPose) {
    poseModelFailed = "all model sources failed — retrying...";
    setTimeout(loadPoseModel, 15000);
  }
}

let detecting = false;

// Single-shot detection — the Pi camera delivers still images, not a video
// stream, so detectStart() does not apply here.
async function detectOnFrame() {
  if (!piFrame || detecting) return;
  if (!bodyPose) {
    detectError = "pose model not loaded yet";
    return;
  }
  detecting = true;
  let watchdog = null;
  try {
    // Guard against a detection that never resolves (e.g. a lost WebGL
    // context) — without this one hang would freeze detections forever.
    const results = await Promise.race([
      bodyPose.detect(piFrame),
      new Promise(function(_, reject) {
        watchdog = setTimeout(function() {
          reject(new Error("detection stalled (>15s)"));
        }, 15000);
      }),
    ]);
    scalePosesToCanvas(results, piFrame);
    gotPoses(results);
    detectError = null;
  } catch (e) {
    detectError = e.message;
    // rate-limit the console noise — one line per 5s at most
    if (millis() - detectWarnedAt > 5000) {
      console.warn("Pose detection failed:", e.message);
      detectWarnedAt = millis();
    }
  } finally {
    clearTimeout(watchdog);
    detecting = false;
  }
}

// ml5 returns keypoints in the source image's pixels; scale them to canvas
// pixels so the presence thresholds (SAME_PERSON_MAX_DIST) keep the same
// meaning they had when the local webcam was shown at canvas size.
function scalePosesToCanvas(results, img) {
  if (!img || !img.width) return;
  const s = width / img.width;
  for (const p of results) {
    for (const k of p.keypoints) {
      k.x *= s;
      k.y *= s;
    }
    // the named shortcuts (pose.nose, pose.leftShoulder, ...) are copies
    for (const name of Object.keys(p)) {
      const v = p[name];
      if (v && typeof v === "object" && !Array.isArray(v) &&
          "x" in v && "confidence" in v) {
        v.x *= s;
        v.y *= s;
      }
    }
  }
}

// callback function for when bodyPose outputs data
function gotPoses(results) {
  // save the output to the poses variable
  poses = results;

  // if there are poses, get the first pose!
  if (poses.length > 0) {
    pose = poses[0];
  } else {
    pose = null;
  }
}

function draw() {
  background(0);

  // draw what the Raspberry Pi camera sees, scaled to the canvas width
  if (piFrame) {
    image(piFrame, 0, 0, width, width * piFrame.height / piFrame.width);
  }

  updatePresence();    // who is in front of the camera?
  updateInteraction(); // scenario 1 / scenario 2 state machine

  readAIReply();
  // drawStatus();
}


// Called by linkAI.js every time the spoken audio finishes playing.
function speechEnded() {
  // Scenario 1: keep the conversation going while the person is still in
  // front of the camera. Scenario 2 replies just play out — the next
  // observation waits for the 30s timer.
  if (engaged) {
    sendtoAI(CONVERSATION_PROMPT);
  }
}

// Small on-screen HUD so the current scenario is visible while testing.
function drawStatus() {
  push();
  noStroke();
  fill(255);
  textAlign(LEFT, TOP);
  textSize(14);
  let line;
  if (engaged) {
    line = "SCENARIO 1 — talking with the person (" +
      nf((millis() - presenceStart) / 1000, 1, 1) + "s)";
    if (aiThinking) line += " — thinking...";
    else if (speechActive) line += " — speaking";
  } else if (aiThinking || speechActive) {
    line = "SCENARIO 2 — robot busy (next observation 10s after it finishes)";
  } else {
    const left = max(0, ceil((FREE_DELAY_MS - (millis() - robotFreeSince)) / 1000));
    line = "SCENARIO 2 — observing (next in " + left + "s)";
    if (personSeen) {
      line += " — person " + nf((millis() - presenceStart) / 1000, 1, 1) + "s / 3.0s";
    }
  }
  // Detection diagnostic: how many people the pose model currently finds in
  // the Pi frame. While aiming the camera: poses: 0 means it cannot see
  // anyone — a face and upper body must be inside the frame for scenario 1.
  line += "  [poses: " + poses.length + "]";
  if (poseModelFailed) line += "  ⚠ pose model: " + poseModelFailed;
  else if (detectError) line += "  ⚠ detect: " + detectError;
  text(line, 20, 20);
  pop();
}

function mousePressed() {
  // manual trigger for testing — also unlocks audio playback for the whole
  // page (browsers block autoplay until the user interacts once)
  loadSynthesizer();
  sendtoAI(OBSERVE_PROMPT);

  updateImage();
}