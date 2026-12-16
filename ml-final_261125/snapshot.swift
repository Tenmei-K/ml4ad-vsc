import AVFoundation
import Foundation
import CoreVideo
import CoreImage
import ImageIO
import UniformTypeIdentifiers

// Minimal webcam frame grabber for macOS (video-stream based, no AVCapturePhotoOutput).
// Usage: snapshot [output.jpg]
// First run triggers a macOS camera-permission prompt; approve it once.

final class FrameGrabber: NSObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    static var imageData: Data?
    static var failed = false
    static var skipped = 0

    func captureOutput(_ output: AVCaptureOutput,
                       didOutput sampleBuffer: CMSampleBuffer,
                       from connection: AVCaptureConnection) {
        // Skip the first ~30 frames: cameras deliver black frames while warming up.
        if FrameGrabber.skipped < 30 {
            FrameGrabber.skipped += 1
            return
        }
        guard FrameGrabber.imageData == nil,
              let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
        let context = CIContext()
        guard let cgImage = context.createCGImage(ciImage, from: ciImage.extent) else {
            FrameGrabber.failed = true
            return
        }
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else {
            FrameGrabber.failed = true
            return
        }
        CGImageDestinationAddImage(dest, cgImage, [
            kCGImageDestinationLossyCompressionQuality: 0.85,
        ] as CFDictionary)
        CGImageDestinationFinalize(dest)
        FrameGrabber.imageData = out as Data
    }
}

guard let device = AVCaptureDevice.default(for: .video) else {
    FileHandle.standardError.write("No camera found\n".data(using: .utf8)!)
    exit(1)
}

switch AVCaptureDevice.authorizationStatus(for: .video) {
case .authorized: FileHandle.standardError.write("camera auth: authorized\n".data(using: .utf8)!)
case .notDetermined: FileHandle.standardError.write("camera auth: notDetermined (requesting...)\n".data(using: .utf8)!)
case .denied: FileHandle.standardError.write("camera auth: DENIED — allow in System Settings > Privacy & Security > Camera\n".data(using: .utf8)!)
case .restricted: FileHandle.standardError.write("camera auth: restricted\n".data(using: .utf8)!)
@unknown default: break
}
if AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined {
    let sem = DispatchSemaphore(value: 0)
    AVCaptureDevice.requestAccess(for: .video) { _ in sem.signal() }
    sem.wait()
}

let session = AVCaptureSession()
session.sessionPreset = .photo

do {
    session.addInput(try AVCaptureDeviceInput(device: device))
} catch {
    FileHandle.standardError.write("Could not open camera: \(error.localizedDescription)\n".data(using: .utf8)!)
    exit(1)
}

let output = AVCaptureVideoDataOutput()
output.videoSettings = [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA]
output.alwaysDiscardsLateVideoFrames = true
let grabber = FrameGrabber()
output.setSampleBufferDelegate(grabber, queue: DispatchQueue(label: "frames"))
session.addOutput(output)
session.startRunning()

// Wait for the session to start, then let the camera settle exposure
// before keeping the first stable frame.
let started = Date()
while !session.isRunning && Date().timeIntervalSince(started) < 5 {
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.1))
}
FileHandle.standardError.write("session running: \(session.isRunning), device: \(device.localizedName)\n".data(using: .utf8)!)
Thread.sleep(forTimeInterval: 1.5)

let deadline = Date().addingTimeInterval(10)
while FrameGrabber.imageData == nil && !FrameGrabber.failed && Date() < deadline {
    RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.1))
}
session.stopRunning()

if FrameGrabber.failed || FrameGrabber.imageData == nil {
    FileHandle.standardError.write("Capture failed\n".data(using: .utf8)!)
    exit(1)
}

let out = CommandLine.arguments.count > 1
    ? CommandLine.arguments[1]
    : "capture.jpg"
try! FrameGrabber.imageData!.write(to: URL(fileURLWithPath: out))
print(out)
