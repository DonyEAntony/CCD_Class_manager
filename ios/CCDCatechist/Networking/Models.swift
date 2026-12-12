import Foundation

// Shapes returned by the server's /api/mobile/v1 endpoints (see mobile-api.js).

struct User: Codable, Equatable {
    let id: Int
    let email: String
    let fullName: String
    let role: String

    var displayName: String { fullName.isEmpty ? email : fullName }

    var roleLabel: String {
        switch role {
        case "admin": return "Administrator"
        case "family_faith_leader": return "Family Faith Leader"
        default: return "Catechist"
        }
    }
}

struct LoginResponse: Decodable {
    let token: String
    let user: User
}

struct MeResponse: Decodable {
    let user: User
}

struct Catechist: Codable, Hashable, Identifiable {
    let id: Int
    let name: String
    let email: String
    let phone: String
    let role: String?
}

struct ClassSession: Codable, Hashable, Identifiable {
    let date: String
    let eventType: String
    let description: String
    let tentative: Bool?

    var id: String { date }

    var eventLabel: String {
        switch eventType {
        case "retreat": return "Retreat"
        case "rehearsal": return "Rehearsal"
        case "mass": return "Mass"
        default: return "Class"
        }
    }

    var eventSymbol: String {
        switch eventType {
        case "retreat": return "mountain.2"
        case "rehearsal": return "music.note.list"
        case "mass": return "building.columns"
        default: return "book"
        }
    }
}

struct ClassSummary: Codable, Hashable, Identifiable {
    let id: Int
    let name: String
    let combinedWith: String?
    let kind: String
    let classTime: String
    let classroom: String
    let catechists: [Catechist]
    let studentCount: Int?
    let nextSession: ClassSession?

    var isAdult: Bool { kind == "adult" }
}

struct ClassListResponse: Decodable {
    let classes: [ClassSummary]
}

enum AttendanceStatus: String, Codable, CaseIterable {
    case present, absent, unmarked
}

struct Student: Codable, Hashable, Identifiable {
    let id: Int
    let name: String
    let age: Int?
    let birthday: String?
    let parentName: String
    let relationship: String
    let email: String
    let phone: String
    let notes: String
    let pending: Bool
    let altarServer: Bool
    let table: Int?
    var status: AttendanceStatus
    let presentCount: Int
    let absentCount: Int
    let attendanceRate: Int?
}

struct ClassDetail: Decodable {
    let classInfo: ClassSummary
    let sessions: [ClassSession]
    let selectedDate: String
    var students: [Student]

    enum CodingKeys: String, CodingKey {
        case classInfo = "class"
        case sessions, selectedDate, students
    }
}

struct AttendanceRecord: Encodable {
    let studentId: Int
    let status: AttendanceStatus
}

struct AttendanceBatch: Encodable {
    let date: String
    let records: [AttendanceRecord]
}

struct MessageRequest: Encodable {
    let subject: String
    let message: String
    let studentIds: [Int]
}

struct MessageResponse: Decodable {
    let sentCount: Int
    let missingEmail: [String]
}

struct OKResponse: Decodable {}

// Session dates travel as plain "yyyy-MM-dd" strings, the same calendar-day values the
// web app stores, so they are parsed in the device's own time zone (no UTC shift).
enum SessionDate {
    private static let parser: DateFormatter = {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.calendar = Calendar(identifier: .gregorian)
        formatter.dateFormat = "yyyy-MM-dd"
        return formatter
    }()

    static func date(_ value: String) -> Date? { parser.date(from: value) }

    static func value(_ date: Date) -> String { parser.string(from: date) }

    static var today: String { value(Date()) }

    static func short(_ value: String) -> String {
        guard let date = date(value) else { return value }
        return date.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day())
    }

    static func long(_ value: String) -> String {
        guard let date = date(value) else { return value }
        return date.formatted(date: .complete, time: .omitted)
    }
}
