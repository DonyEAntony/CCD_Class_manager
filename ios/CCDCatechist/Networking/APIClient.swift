import Foundation

struct APIError: LocalizedError {
    let message: String
    let status: Int?

    var errorDescription: String? { message }
    var isUnauthorized: Bool { status == 401 }
}

/// Thin wrapper over URLSession for the parish server's mobile API.
struct APIClient {
    let baseURL: URL
    let token: String?

    private static let decoder = JSONDecoder()
    private static let encoder = JSONEncoder()

    private struct ErrorBody: Decodable { let error: String? }

    func get<Response: Decodable>(_ path: String, query: [URLQueryItem] = []) async throws -> Response {
        try await send("GET", path, query: query, body: Optional<String>.none)
    }

    func send<Body: Encodable, Response: Decodable>(
        _ method: String,
        _ path: String,
        query: [URLQueryItem] = [],
        body: Body?
    ) async throws -> Response {
        var components = URLComponents(
            url: baseURL.appendingPathComponent("api/mobile/v1").appendingPathComponent(path),
            resolvingAgainstBaseURL: false
        )
        if !query.isEmpty { components?.queryItems = query }
        guard let url = components?.url else {
            throw APIError(message: "The server address is not valid.", status: nil)
        }

        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 30
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try Self.encoder.encode(body)
        }

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await URLSession.shared.data(for: request)
        } catch let error as URLError where error.code == .cancelled {
            throw CancellationError()
        } catch {
            throw APIError(message: "Could not reach the parish server. Check your internet connection and try again.", status: nil)
        }

        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let serverMessage = (try? Self.decoder.decode(ErrorBody.self, from: data))?.error
            throw APIError(message: serverMessage ?? "The server returned an error (\(status)).", status: status)
        }
        do {
            return try Self.decoder.decode(Response.self, from: data)
        } catch {
            throw APIError(message: "The server sent a response this app does not understand. Is the address correct?", status: status)
        }
    }
}
