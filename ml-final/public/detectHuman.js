// Presence tracking. ml5 gives no persistent person IDs, so "the same person"
// is recognized by the nose staying within SAME_PERSON_MAX_DIST between
// consecutive detections; a bigger jump means someone new appeared.
let personSeen = false;    // someone is in front of the camera right now
let presenceStart = 0;     // when the current (same) person first appeared
let lastNosePos = null;    // last known nose position
let lastSeenAt = 0;        // last time any pose was detected

let engaged = false;       // true while scenario 1 (talking to a person) runs
let robotFreeSince = 0;    // when the robot last became free (0 while busy) —
                           // scenario 2 fires FREE_DELAY_MS after this

// While the robot is waiting for the AI or speaking, the heavy TTS/model work
// can starve pose detection for seconds at a time, so detections arrive late
// or not at all. Judging presence by the normal grace during those stretches
// made every generated audio look like the person leaving — which reset the
// scenario. A much longer grace applies while the pipeline is busy.
const BUSY_LOST_GRACE_MS = 12000;

// ml5 poses expose named keypoints (pose.nose); fall back to a lookup in the
// keypoints array for versions where only the array is present.
function getNose(p) {
  if (p.nose) return p.nose;
  return (p.keypoints || []).find((k) => k.name === "nose") || null;
}

// Track whether the SAME person is continuously in front of the camera.
// A detection gap (e.g. caused by the TTS stalling the page) never resets
// the scenario by itself: only a nose that reappears somewhere else — or no
// detection at all for longer than the grace period — means the person left.
function updatePresence() {
  const now = millis();
  const grace = (aiThinking || speechActive) ? BUSY_LOST_GRACE_MS : PERSON_LOST_GRACE_MS;

  if (pose) {
    const nose = getNose(pose);
    if (nose) {
      const gap = now - lastSeenAt;
      const moved = personSeen && lastNosePos &&
        dist(nose.x, nose.y, lastNosePos.x, lastNosePos.y) > SAME_PERSON_MAX_DIST;

      if (personSeen && lastNosePos && gap <= grace) {
        // continuous detection — a big jump means a different person
        if (moved) {
          if (engaged) endEngagement(); // the person we were talking to left
          presenceStart = now;          // a different person just appeared
        }
      } else if (!personSeen || !lastNosePos) {
        // very first detection ever — start the presence timer
        presenceStart = now;
      } else if (moved) {
        // detection resumed after a gap and the person is somewhere else —
        // treat it as someone new
        if (engaged) endEngagement();
        presenceStart = now;
      }
      // else: detection resumed after a gap but the person is right where
      // they were last seen — the SAME person continues; keep presenceStart
      // and the ongoing engagement intact.

      personSeen = true;
      lastNosePos = { x: nose.x, y: nose.y };
      lastSeenAt = now;
    }
  } else if (personSeen && now - lastSeenAt > grace) {
    // nobody detected for longer than the grace period — the person left
    personSeen = false;
    lastNosePos = null;
    if (engaged) endEngagement();
  }
}

function updateInteraction() {
  const now = millis();

  if (engaged) return; // scenario 1 runs entirely on the speech-ended chain

  // Scenario 1 takes priority: the same person has been standing in front of
  // the camera for more than 3 seconds. Start the conversation the moment
  // the robot is free — never let the opener be silently dropped while a
  // request is in flight:
  //   - mid-speech: wait for the current line to end, then engage;
  //   - mid-request (an observation): abort it so the person is not kept
  //     waiting, and engage on the next frame once the pipeline is free.
  // Every following turn is triggered by speechEnded() when audio finishes.
  if (personSeen && now - presenceStart >= PRESENCE_THRESHOLD_MS) {
    if (speechActive) return;
    if (aiThinking) {
      cancelAIRequest();
      return;
    }
    engaged = true;
    sendtoAI(CONVERSATION_PROMPT);
    return;
  }

  // Scenario 2 — nobody stopping in front of the camera: post observations
  // of the environment 5 seconds after the robot is free again (a request
  // finished and the last line is done speaking). The pause restarts every
  // time the robot goes busy, so it never talks over itself and always
  // breathes briefly between cycles.
  if (aiThinking || speechActive) {
    robotFreeSince = 0; // busy — the 5s pause starts when the robot frees up
  } else {
    if (!robotFreeSince) robotFreeSince = now;
    if (now - robotFreeSince >= FREE_DELAY_MS) {
      robotFreeSince = 0;
      sendtoAI(OBSERVE_PROMPT);
    }
  }
}

function endEngagement() {
  engaged = false;
  conversationHistory = []; // the conversation is over — start fresh next time
  robotFreeSince = 0;       // the 5s observation pause starts over from now
}