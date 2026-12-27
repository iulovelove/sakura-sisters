import SwiftUI
import AVFoundation

@main
struct SakuraSistersApp: App {
    init() {
        // 允许语音消息在静音开关打开时也能播放，并支持内联视频/音频。
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .default)
    }

    var body: some Scene {
        WindowGroup {
            ContentView()
        }
    }
}
