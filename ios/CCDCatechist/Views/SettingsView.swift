import SwiftUI

@MainActor
struct SettingsView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var confirmingSignOut = false

    var body: some View {
        NavigationStack {
            List {
                if let user = session.user {
                    Section("Signed in as") {
                        LabeledContent("Name", value: user.displayName)
                        LabeledContent("Email", value: user.email)
                        LabeledContent("Role", value: user.roleLabel)
                    }
                }
                Section("Server") {
                    Text(session.serverAddress)
                        .font(.footnote.monospaced())
                        .foregroundStyle(.secondary)
                    if let url = session.serverURL {
                        Link(destination: url) {
                            Label("Open the website", systemImage: "safari")
                        }
                        Link(destination: url.appendingPathComponent("privacy")) {
                            Label("Privacy Policy", systemImage: "hand.raised")
                        }
                    }
                }
                if session.isStaff {
                    Section {
                        Text("Student and family information in this app is confidential. Use it only for your ministry with this class, and keep your phone locked.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }
                Section {
                    Button("Sign Out", role: .destructive) { confirmingSignOut = true }
                }
            }
            .navigationTitle("Account")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .confirmationDialog("Sign out of Faith Formation?", isPresented: $confirmingSignOut, titleVisibility: .visible) {
                Button("Sign Out", role: .destructive) {
                    Task {
                        await session.signOut()
                        dismiss()
                    }
                }
            }
        }
    }
}
