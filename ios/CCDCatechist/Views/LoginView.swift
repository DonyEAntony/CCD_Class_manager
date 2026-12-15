import AuthenticationServices
import SwiftUI

@MainActor
struct LoginView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.webAuthenticationSession) private var webAuthenticationSession
    @State private var email = ""
    @State private var password = ""
    @State private var isSigningIn = false
    @State private var errorMessage: String?
    @FocusState private var focusedField: Field?

    private enum Field { case server, email, password }

    var body: some View {
        @Bindable var session = session
        NavigationStack {
            Form {
                Section {
                    VStack(spacing: 10) {
                        Image(systemName: "book.closed.fill")
                            .font(.system(size: 44))
                            .foregroundStyle(Theme.gold)
                        Text("Faith Formation")
                            .font(.system(.largeTitle, design: .serif, weight: .semibold))
                            .foregroundStyle(Theme.navy)
                        Text("Families: see your children's classes, schedule and messages. Catechists: take attendance and reach families.")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 8)
                    .listRowBackground(Color.clear)
                }

                Section {
                    TextField("Parish website", text: $session.serverAddress, prompt: Text("https://faithformation.example.org"))
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($focusedField, equals: .server)
                        .submitLabel(.next)
                        .onSubmit { focusedField = .email }
                } header: {
                    Text("Server")
                } footer: {
                    Text("The address of your parish's faith formation website.")
                }

                Section("Your account") {
                    TextField("Email", text: $email)
                        .keyboardType(.emailAddress)
                        .textContentType(.username)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($focusedField, equals: .email)
                        .submitLabel(.next)
                        .onSubmit { focusedField = .password }
                    SecureField("Password", text: $password)
                        .textContentType(.password)
                        .focused($focusedField, equals: .password)
                        .submitLabel(.go)
                        .onSubmit(signIn)
                }

                if let errorMessage {
                    Section {
                        Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(Theme.absent)
                    }
                }

                Section {
                    Button(action: signIn) {
                        HStack {
                            Spacer()
                            if isSigningIn { ProgressView() } else { Text("Sign In").bold() }
                            Spacer()
                        }
                    }
                    .disabled(isSigningIn || email.isEmpty || password.isEmpty)
                } footer: {
                    Text("Use the same email and password as the website.")
                }

                Section {
                    Button(action: signInWithGoogle) {
                        HStack(spacing: 10) {
                            Spacer()
                            Text("G")
                                .font(.system(size: 17, weight: .bold, design: .rounded))
                                .foregroundStyle(.white)
                                .frame(width: 24, height: 24)
                                .background(Color(red: 0.26, green: 0.52, blue: 0.96), in: Circle())
                                .accessibilityHidden(true)
                            Text("Sign in with Google").bold()
                            Spacer()
                        }
                    }
                    .disabled(isSigningIn)
                } footer: {
                    Text("Use this if you sign in to the parish website with Google.")
                }

                // The policy lives on the parish website, so it can be shown once an address is entered.
                if let url = session.serverURL?.appendingPathComponent("privacy") {
                    Section {
                        Link("Privacy Policy", destination: url)
                            .font(.footnote)
                            .frame(maxWidth: .infinity)
                    }
                    .listRowBackground(Color.clear)
                }
            }
            .navigationBarTitleDisplayMode(.inline)
        }
    }

    private func signIn() {
        guard !isSigningIn, !email.isEmpty, !password.isEmpty else { return }
        isSigningIn = true
        errorMessage = nil
        Task {
            defer { isSigningIn = false }
            do {
                try await session.signIn(email: email, password: password)
            } catch {
                errorMessage = error.localizedDescription
            }
        }
    }

    private func signInWithGoogle() {
        guard !isSigningIn else { return }
        isSigningIn = true
        errorMessage = nil
        Task {
            defer { isSigningIn = false }
            do {
                try await session.signInWithGoogle(using: webAuthenticationSession)
            } catch is CancellationError {
                // The user closed the Google sheet; nothing to report.
            } catch {
                errorMessage = error.localizedDescription
            }
        }
    }
}
