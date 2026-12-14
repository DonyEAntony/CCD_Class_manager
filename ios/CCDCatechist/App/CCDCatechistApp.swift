import SwiftUI

@main
struct CCDCatechistApp: App {
    @State private var session = AppSession()

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(session)
                .tint(Theme.forest)
        }
    }
}

@MainActor
struct RootView: View {
    @Environment(AppSession.self) private var session

    var body: some View {
        Group {
            switch session.state {
            case .checking:
                ProgressView("Loading…")
                    .task { await session.restore() }
            case .signedOut:
                LoginView()
            case .signedIn:
                if session.isStaff { StaffHomeView() } else { FamilyHomeView() }
            }
        }
        .animation(.default, value: session.state)
    }
}

/// Colors from the parish website's design system (public/styles.css).
enum Theme {
    static let forest = Color(red: 0x2F / 255, green: 0x6B / 255, blue: 0x3F / 255)
    static let navy = Color(red: 0x1D / 255, green: 0x31 / 255, blue: 0x31 / 255)
    static let gold = Color(red: 0xD4 / 255, green: 0xAF / 255, blue: 0x37 / 255)
    static let absent = Color(red: 0xB4 / 255, green: 0x3C / 255, blue: 0x2F / 255)
}
