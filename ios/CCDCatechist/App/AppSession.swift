import Foundation
import Observation
import UIKit

/// Holds who is signed in and which parish server the app talks to.
@MainActor
@Observable
final class AppSession {
    enum State { case checking, signedOut, signedIn }

    private static let serverKey = "serverURL"
    static let defaultServer = "https://"

    private(set) var state: State = .checking
    private(set) var user: User?
    var serverAddress: String
    private var token: String?

    init() {
        serverAddress = UserDefaults.standard.string(forKey: Self.serverKey) ?? Self.defaultServer
        token = KeychainStore.load()
    }

    var serverURL: URL? {
        let trimmed = serverAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed), let scheme = url.scheme?.lowercased(),
              ["https", "http"].contains(scheme), url.host != nil else { return nil }
        return url
    }

    var client: APIClient? {
        guard let serverURL else { return nil }
        return APIClient(baseURL: serverURL, token: token)
    }

    /// Confirms a saved token still works when the app launches.
    func restore() async {
        guard token != nil, let client else {
            state = .signedOut
            return
        }
        do {
            let response: MeResponse = try await client.get("me")
            user = response.user
            state = .signedIn
        } catch let error as APIError where error.isUnauthorized {
            clearCredentials()
        } catch {
            // Offline at launch: keep the saved sign-in; screens will show their own errors.
            state = .signedIn
        }
    }

    func signIn(email: String, password: String) async throws {
        guard let serverURL else {
            throw APIError(message: "Enter the parish website address, starting with https://", status: nil)
        }
        struct Credentials: Encodable { let email: String; let password: String; let deviceName: String }
        let body = Credentials(email: email, password: password, deviceName: UIDevice.current.name)
        let response: LoginResponse = try await APIClient(baseURL: serverURL, token: nil)
            .send("POST", "auth/login", body: body)
        UserDefaults.standard.set(serverURL.absoluteString, forKey: Self.serverKey)
        KeychainStore.save(response.token)
        token = response.token
        user = response.user
        state = .signedIn
    }

    func signOut() async {
        if let client {
            let _: OKResponse? = try? await client.send("POST", "auth/logout", body: Optional<String>.none)
        }
        clearCredentials()
    }

    /// Called by screens when the server rejects the token (expired or revoked).
    func handle(_ error: Error) -> String? {
        if let apiError = error as? APIError, apiError.isUnauthorized {
            clearCredentials()
            return nil
        }
        if error is CancellationError { return nil }
        return error.localizedDescription
    }

    private func clearCredentials() {
        KeychainStore.delete()
        token = nil
        user = nil
        state = .signedOut
    }
}
