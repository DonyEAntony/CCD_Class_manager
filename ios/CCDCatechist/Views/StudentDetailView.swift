import SwiftUI

struct StudentDetailView: View {
    let student: Student
    let className: String

    var body: some View {
        List {
            Section {
                VStack(alignment: .leading, spacing: 6) {
                    Text(student.name)
                        .font(.system(.title2, design: .serif, weight: .semibold))
                        .foregroundStyle(Theme.navy)
                    Text(className).font(.subheadline).foregroundStyle(.secondary)
                    StudentBadges(student: student)
                }
                .padding(.vertical, 4)
            }

            Section("Attendance") {
                LabeledContent("Present", value: "\(student.presentCount)")
                LabeledContent("Absent", value: "\(student.absentCount)")
                if let rate = student.attendanceRate {
                    LabeledContent("Attendance rate") {
                        Text("\(rate)%").foregroundStyle(rate < 75 ? Theme.absent : Theme.forest)
                    }
                }
            }

            if !student.notes.isEmpty {
                Section("Notes for the catechist") {
                    Text(student.notes)
                }
            }

            Section("Family contact") {
                if !student.parentName.isEmpty {
                    LabeledContent(student.relationship.isEmpty ? "Parent" : student.relationship.capitalized,
                                   value: student.parentName)
                }
                if let phone = dialable(student.phone) {
                    Link(destination: URL(string: "tel:\(phone)")!) {
                        Label(student.phone, systemImage: "phone.fill")
                    }
                    Link(destination: URL(string: "sms:\(phone)")!) {
                        Label("Send a text", systemImage: "message.fill")
                    }
                }
                if !student.email.isEmpty, let url = URL(string: "mailto:\(student.email)") {
                    Link(destination: url) {
                        Label(student.email, systemImage: "envelope.fill")
                    }
                }
                if student.parentName.isEmpty && student.phone.isEmpty && student.email.isEmpty {
                    Text("No contact information on file.").foregroundStyle(.secondary)
                }
            }

            Section("Details") {
                if let age = student.age { LabeledContent("Age", value: "\(age)") }
                if let birthday = student.birthday, let date = SessionDate.date(birthday) {
                    LabeledContent("Birthday", value: date.formatted(.dateTime.month(.wide).day()))
                }
                if let table = student.table { LabeledContent("Table", value: "\(table)") }
                LabeledContent("Registration", value: student.pending ? "Pending acceptance" : "Accepted")
            }
        }
        .navigationTitle(student.name)
        .navigationBarTitleDisplayMode(.inline)
    }

    /// Strips formatting so "(555) 123-4567" becomes a dialable "5551234567".
    private func dialable(_ phone: String) -> String? {
        let digits = phone.filter { $0.isNumber || $0 == "+" }
        return digits.count >= 7 ? digits : nil
    }
}
