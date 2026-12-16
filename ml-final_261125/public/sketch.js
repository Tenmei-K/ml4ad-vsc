let video;
let bodyPose;
let poses = [];
let pose;

let bodyX = 0;
let bodyY = 0; // detected bodypart position

async function setup() {
  let canvas = createCanvas(windowWidth, windowHeight);
  canvas.parent("p5-canvas-container");
  imageMode(CORNER);

  bodyPose = await ml5.bodyPose({ flipped: true });

  background(0);

  video = createCapture(VIDEO, { flipped: true });
  video.size(windowWidth, windowWidth * 480 / 640);
  video.hide();

  // start detecting poses in the webcam video
  bodyPose.detectStart(video, gotPoses);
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

  // draw the webcam video
  image(video, 0, 0);

  if (pose) {
    // if there is a pose dectected
    // store the bodypart's coordinates as bodyX and bodyY.
    bodyX = pose.nose.x;
    bodyY = pose.nose.y;

    // display the detected position
    // noStroke();
    // fill(0, 255, 0);
    // circle(bodyX, bodyY, 10);
  }

  // linkAI();
  drawAIReply();

}

function mousePressed() {
  sendtoAI();
}