import AuthenticationServices
import CryptoKit
import Foundation
import Observation
import Security
import SwiftUI // WebAuthenticationSession (Sign in with Google) is in the SwiftUI part of AuthenticationServices
import UIKit

/// Holds who is signed in and which parish server the app talks to.
@MainActor
@Observable
final class AppSession {
    enum State { case checking, signedOut, signedIn }

    private static let serverKey = "serverURL"
    // Name, email and role of the signed-in account (not the token), so the right home
    // screen (family or teacher) appears even when the app launches offline.
    private static let userKey = "signedInUser"
    static let defaultServer = "https://"

    private(set) var state: State = .checking
    private(set) var user: User?
    var serverAddress: String
    private var token: String?

    init() {
        serverAddress = UserDefaults.standard.string(forKey: Self.serverKey) ?? Self.defaultServer
        token = KeychainStore.load()
        if token != nil, let data = UserDefaults.standard.data(forKey: Self.userKey) {
            user = try? JSONDecoder().decode(User.self, from: data)
        }
    }

    /// Staff see their classes; everyone else sees the family screens.
    var isStaff: Bool { user?.isStaff ?? false }

    private static func saveUser(_ user: User?) {
        if let user, let data = try? JSONEncoder().encode(user) {
            UserDefaults.standard.set(data, forKey: userKey)
        } else {
            UserDefaults.standard.removeObject(forKey: userKey)
        }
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
            Self.saveUser(response.user)
            state = .signedIn
        } catch let error as APIError where error.isUnauthorized {
            clearCredentials()
        } catch {
            // Offline at launch: keep the saved sign-in (and cached role); screens will
            // show their own connection errors. Without a cached role, ask to sign in.
            state = user == nil ? .signedOut : .signedIn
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
        complete(response, serverURL: serverURL)
    }

    /// Sign in with Google through the parish website's own Google login, shown in a
    /// private browser sheet. The server answers with a one-time code on the
    /// ccdcatechist:// link, which only this app instance can redeem (PKCE).
    func signInWithGoogle(using webAuthenticationSession: WebAuthenticationSession) async throws {
        guard let serverURL else {
            throw APIError(message: "Enter the parish website address, starting with https://", status: nil)
        }
        let verifier = Self.randomURLSafeString(byteCount: 32)
        let requestState = Self.randomURLSafeString(byteCount: 16)
        var components = URLComponents(
            url: serverURL.appendingPathComponent("api/mobile/v1/auth/google/start"),
            resolvingAgainstBaseURL: false
        )
        components?.queryItems = [
            URLQueryItem(name: "code_challenge", value: Self.pkceChallenge(for: verifier)),
            URLQueryItem(name: "state", value: requestState),
        ]
        guard let startURL = components?.url else {
            throw APIError(message: "The server address is not valid.", status: nil)
        }

        let callbackURL: URL
        do {
            callbackURL = try await webAuthenticationSession.authenticate(
                using: startURL,
                callbackURLScheme: Self.callbackScheme,
                preferredBrowserSession: .ephemeral
            )
        } catch let error as ASWebAuthenticationSessionError where error.code == .canceledLogin {
            throw CancellationError()
        }

        let items = URLComponents(url: callbackURL, resolvingAgainstBaseURL: false)?.queryItems ?? []
        let value = { (name: String) in items.first(where: { $0.name == name })?.value }
        guard value("state") == requestState else {
            throw APIError(message: "The sign-in response did not match this request. Please try again.", status: nil)
        }
        if let message = value("error") {
            throw APIError(message: message, status: nil)
        }
        guard let code = value("code") else {
            throw APIError(message: "Google sign-in did not complete. Please try again.", status: nil)
        }

        struct Exchange: Encodable { let code: String; let codeVerifier: String; let deviceName: String }
        let response: LoginResponse = try await APIClient(baseURL: serverURL, token: nil).send(
            "POST", "auth/google/exchange",
            body: Exchange(code: code, codeVerifier: verifier, deviceName: UIDevice.current.name)
        )
        complete(response, serverURL: serverURL)
    }

    private static let callbackScheme = "ccdcatechist"

    private func complete(_ response: LoginResponse, serverURL: URL) {
        UserDefaults.standard.set(serverURL.absoluteString, forKey: Self.serverKey)
        KeychainStore.save(response.token)
        token = response.token
        user = response.user
        Self.saveUser(response.user)
        state = .signedIn
    }

    private static func randomURLSafeString(byteCount: Int) -> String {
        var bytes = [UInt8](repeating: 0, count: byteCount)
        _ = SecRandomCopyBytes(kSecRandomDefault, byteCount, &bytes)
        return base64URL(Data(bytes))
    }

    private static func pkceChallenge(for verifier: String) -> String {
        base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
    }

    private static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    func signOut() async {
        if let client {
            let _: OKResponse? = try? await client.send("POST", "auth/logout", body: Optional<String>.none)
        }
        clearCredentials()
    }

    /// Permanently deletes the signed-in account on the server, then signs out locally.
    /// Throws (and stays signed in) if the server refuses, e.g. for the only administrator.
    func deleteAccount() async throws {
        guard let client else {
            throw APIError(message: "The server address is not valid.", status: nil)
        }
        struct Confirmation: Encodable { let confirm = "DELETE" }
        let _: OKResponse = try await client.send("POST", "account/delete", body: Confirmation())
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
        Self.saveUser(nil)
        state = .signedOut
    }
}
