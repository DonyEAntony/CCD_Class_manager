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
                Section {
                    NavigationLink {
                        DeleteAccountView()
                    } label: {
                        Text("Delete Account").foregroundStyle(Theme.absent)
                    }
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

/// In-app account deletion (required by the App Store). Explains what is removed and what
/// the parish keeps, and asks the user to type DELETE before anything happens.
@MainActor
struct DeleteAccountView: View {
    @Environment(AppSession.self) private var session
    @State private var confirmation = ""
    @State private var isDeleting = false
    @State private var errorMessage: String?
    @State private var showingFinalCheck = false

    private var confirmed: Bool {
        confirmation.trimmingCharacters(in: .whitespaces).uppercased() == "DELETE"
    }

    var body: some View {
        Form {
            Section {
                Label("This can't be undone.", systemImage: "exclamationmark.triangle.fill")
                    .foregroundStyle(Theme.absent)
                    .font(.headline)
            }

            Section("What happens") {
                bullet("Your name, email address, phone number, password and Google sign-in link are removed from your account.")
                bullet("You are signed out on every device and can no longer sign in, on the app or the website.")
                if session.isStaff {
                    bullet("You are removed from the classes you teach.")
                }
                bullet("The Faith Formation office is notified.")
            }

            Section {
                bullet("Registration, attendance, payment and message records stay with the parish but are no longer connected to a sign-in. Sacramental records may need to be kept under Church record-keeping norms.")
                bullet("To ask the office to delete those records too, email faithformation@saintmatthewcatholicchurch.org.")
                if let url = session.serverURL?.appendingPathComponent("privacy") {
                    Link("Read the privacy policy", destination: url)
                }
            } header: {
                Text("What the parish keeps")
            }

            Section {
                TextField("Type DELETE to confirm", text: $confirmation)
                    .textInputAutocapitalization(.characters)
                    .autocorrectionDisabled()
            } footer: {
                Text("Want to use the app again later? You can create a new account on the parish website.")
            }

            if let errorMessage {
                Section {
                    Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                        .foregroundStyle(Theme.absent)
                }
            }

            Section {
                Button(role: .destructive) {
                    showingFinalCheck = true
                } label: {
                    HStack {
                        Spacer()
                        if isDeleting { ProgressView() } else { Text("Delete My Account").bold() }
                        Spacer()
                    }
                }
                .disabled(!confirmed || isDeleting)
            }
        }
        .navigationTitle("Delete Account")
        .navigationBarTitleDisplayMode(.inline)
        .confirmationDialog("Delete your account permanently?", isPresented: $showingFinalCheck, titleVisibility: .visible) {
            Button("Delete Account", role: .destructive, action: deleteAccount)
        }
    }

    private func bullet(_ text: String) -> some View {
        Label {
            Text(text)
        } icon: {
            Image(systemName: "circle.fill").font(.system(size: 6))
        }
        .font(.subheadline)
    }

    private func deleteAccount() {
        isDeleting = true
        errorMessage = nil
        Task {
            defer { isDeleting = false }
            do {
                // On success the session signs out and the app returns to the sign-in screen.
                try await session.deleteAccount()
            } catch {
                errorMessage = session.handle(error) ?? "Your account could not be deleted. Please try again."
            }
        }
    }
}
