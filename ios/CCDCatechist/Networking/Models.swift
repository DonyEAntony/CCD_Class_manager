import Foundation

// Shapes returned by the server's /api/mobile/v1 endpoints (see mobile-api.js).

struct User: Codable, Equatable {
    let id: Int
    let email: String
    let fullName: String
    let role: String
    /// Catechists, Family Faith leaders and admins. Everyone else is a parent/family account.
    let isStaff: Bool

    var displayName: String { fullName.isEmpty ? email : fullName }

    var roleLabel: String {
        switch role {
        case "admin": return "Administrator"
        case "family_faith_leader": return "Family Faith Leader"
        case "catechist": return "Catechist"
        default: return "Parent / Family"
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

// MARK: - Parents

struct FamilyResponse: Decodable {
    let children: [Child]
    let payments: FamilyPayments
}

struct Child: Decodable, Hashable, Identifiable {
    let id: Int
    let name: String
    let grade: String
    let status: String
    let statusLabel: String
    let schoolYear: String
    let classInfo: ChildClass?
    let upcomingSessions: [ClassSession]
    let attendance: AttendanceSummary

    enum CodingKeys: String, CodingKey {
        case classInfo = "class"
        case id, name, grade, status, statusLabel, schoolYear, upcomingSessions, attendance
    }

    var isEnrolled: Bool { status == "admitted" }
}

struct ChildClass: Decodable, Hashable {
    let id: Int
    let name: String
    let classTime: String
    let classroom: String
    let catechists: [String]
}

struct AttendanceSummary: Decodable, Hashable {
    let present: Int
    let absent: Int
}

struct FamilyPayments: Decodable, Hashable {
    /// nil while the office still needs to confirm the family's charges.
    let balance: Double?
    let totalPaid: Double?
    let needsOfficeReview: Bool
    let years: [PaymentYear]
    let history: [PaymentRecord]
}

struct PaymentYear: Decodable, Hashable, Identifiable {
    let schoolYear: String
    let fees: Double
    let paid: Double
    let balance: Double?

    var id: String { schoolYear }
}

struct PaymentRecord: Decodable, Hashable, Identifiable {
    let id: String
    let amount: Double?
    let date: String?
    let method: String
    let students: [String]
}

enum Money {
    static func format(_ amount: Double) -> String {
        amount.formatted(.currency(code: "USD"))
    }
}

// MARK: - Messages

struct ConversationListResponse: Decodable {
    let conversations: [ConversationSummary]
    let contacts: [MessageContact]
}

struct ConversationSummary: Decodable, Hashable, Identifiable {
    let id: Int
    let classId: Int
    let parentId: Int
    let classLabel: String
    let familyName: String
    let preview: String
    let updatedAt: String?
    let unread: Int
}

/// Someone this user can start (or continue) a conversation with: one family in one class.
struct MessageContact: Decodable, Hashable, Identifiable {
    let classId: Int
    let parentId: Int
    let label: String
    let detail: String

    var id: String { "\(classId):\(parentId)" }
}

/// Where a conversation screen points: an existing conversation, or a new one with a
/// family's class team that is created when the first message is sent.
struct ConversationTarget: Hashable {
    let classId: Int
    let parentId: Int
    let title: String
    var conversationId: Int?
}

struct ConversationDetail: Decodable {
    let id: Int
    let classId: Int
    let parentId: Int
    let classLabel: String
    let familyName: String
    let canReply: Bool
    let messages: [ChatMessage]
}

struct ChatMessage: Decodable, Hashable, Identifiable {
    let id: Int
    let body: String
    let senderName: String
    let fromStaff: Bool
    let mine: Bool
    let createdAt: String

    var date: Date? { Timestamp.date(createdAt) }
}

struct PostMessageRequest: Encodable {
    let classId: Int
    let parentId: Int
    let body: String
    let submissionKey: String
}

struct PostMessageResponse: Decodable {
    let conversationId: Int
}

enum Timestamp {
    private static let parser = ISO8601DateFormatter()

    static func date(_ value: String?) -> Date? {
        guard let value else { return nil }
        return parser.date(from: value)
    }

    /// "3:05 PM" today, "Mon" this week, otherwise "Dec 1".
    static func short(_ value: String?) -> String {
        guard let date = date(value) else { return "" }
        let calendar = Calendar.current
        if calendar.isDateInToday(date) { return date.formatted(date: .omitted, time: .shortened) }
        if let days = calendar.dateComponents([.day], from: date, to: .now).day, days < 7 {
            return date.formatted(.dateTime.weekday(.abbreviated))
        }
        return date.formatted(.dateTime.month(.abbreviated).day())
    }
}
