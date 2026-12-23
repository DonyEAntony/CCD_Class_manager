import SwiftUI

/// Catechists and staff: their classes, class conversations, and — when they also have
/// children registered — their own family's page.
@MainActor
struct StaffHomeView: View {
    @Environment(AppSession.self) private var session
    @State private var hasChildren = false

    var body: some View {
        TabView {
            ClassListView()
                .tabItem { Label("Classes", systemImage: "person.3") }
            MessagesView()
                .tabItem { Label("Messages", systemImage: "bubble.left.and.bubble.right") }
            if hasChildren {
                FamilyView()
                    .tabItem { Label("My Family", systemImage: "figure.2.and.child.holdinghands") }
            }
        }
        .task {
            // Many catechists are parents too; show their family tab only when it has something.
            guard let client = session.client,
                  let family: FamilyResponse = try? await client.get("family") else { return }
            hasChildren = !family.children.isEmpty
        }
    }
}

/// Parents and families: their children's classes, schedules, attendance and balance,
/// and conversations with each class's team.
@MainActor
struct FamilyHomeView: View {
    var body: some View {
        TabView {
            FamilyView()
                .tabItem { Label("My Family", systemImage: "figure.2.and.child.holdinghands") }
            MessagesView()
                .tabItem { Label("Messages", systemImage: "bubble.left.and.bubble.right") }
        }
    }
}
