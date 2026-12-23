import SwiftUI

/// Emails the families of selected students through the parish server, the same way the
/// website's "Message families" dialog does (one Bcc'd email, with a copy to you).
@MainActor
struct ComposeMessageView: View {
    let classId: Int
    let className: String
    let students: [Student]

    @Environment(AppSession.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var selected: Set<Int>
    @State private var subject: String
    @State private var message = ""
    @State private var isSending = false
    @State private var errorMessage: String?
    @State private var result: MessageResponse?

    init(classId: Int, className: String, students: [Student]) {
        self.classId = classId
        self.className = className
        self.students = students
        _selected = State(initialValue: Set(students.map(\.id)))
        _subject = State(initialValue: "\(className) update")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Message") {
                    TextField("Subject", text: $subject)
                    TextEditor(text: $message)
                        .frame(minHeight: 160)
                        .overlay(alignment: .topLeading) {
                            if message.isEmpty {
                                Text("Write to families…")
                                    .foregroundStyle(.tertiary)
                                    .padding(.top, 8)
                                    .padding(.leading, 5)
                                    .allowsHitTesting(false)
                            }
                        }
                }

                if let errorMessage {
                    Section {
                        Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(Theme.absent)
                    }
                }

                Section {
                    Button(allSelected ? "Deselect all" : "Select all") {
                        selected = allSelected ? [] : Set(students.map(\.id))
                    }
                    ForEach(students) { student in
                        Button {
                            if selected.contains(student.id) { selected.remove(student.id) } else { selected.insert(student.id) }
                        } label: {
                            HStack {
                                Image(systemName: selected.contains(student.id) ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(selected.contains(student.id) ? Theme.forest : Color.secondary)
                                VStack(alignment: .leading) {
                                    Text(student.name).foregroundStyle(Color.primary)
                                    if student.email.isEmpty {
                                        Text("No email on file").font(.caption).foregroundStyle(Theme.absent)
                                    }
                                }
                            }
                        }
                    }
                } header: {
                    Text("Recipients (\(selected.count) of \(students.count))")
                } footer: {
                    Text("Families receive one email each, with their addresses hidden from each other. You receive a copy, and replies come to your email.")
                }
            }
            .navigationTitle("Message Families")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if isSending {
                        ProgressView()
                    } else {
                        Button("Send", action: send)
                            .disabled(message.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || selected.isEmpty)
                    }
                }
            }
            .interactiveDismissDisabled(isSending || !message.isEmpty)
            .alert("Message sent", isPresented: Binding(get: { result != nil }, set: { if !$0 { result = nil } })) {
                Button("Done") { dismiss() }
            } message: {
                if let result {
                    let families = result.sentCount == 1 ? "1 family" : "\(result.sentCount) families"
                    if result.missingEmail.isEmpty {
                        Text("Sent to \(families).")
                    } else {
                        Text("Sent to \(families). No email on file for: \(result.missingEmail.joined(separator: ", ")).")
                    }
                }
            }
        }
    }

    private var allSelected: Bool { selected.count == students.count }

    private func send() {
        guard let client = session.client else { return }
        isSending = true
        errorMessage = nil
        let request = MessageRequest(subject: subject, message: message, studentIds: Array(selected))
        Task {
            defer { isSending = false }
            do {
                let response: MessageResponse = try await client.send("POST", "classes/\(classId)/message", body: request)
                result = response
            } catch {
                errorMessage = session.handle(error)
            }
        }
    }
}
