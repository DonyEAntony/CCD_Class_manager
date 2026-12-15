import SwiftUI

@MainActor
struct ClassDetailView: View {
    let summary: ClassSummary

    @Environment(AppSession.self) private var session
    @State private var detail: ClassDetail?
    @State private var tab: Tab = .attendance
    @State private var errorMessage: String?
    @State private var searchText = ""
    @State private var showingCompose = false

    // Attendance marks not yet confirmed by the server, for `pendingDate`. Taps are saved
    // automatically a moment after the last change, so a row of quick taps goes up as one
    // request; if the network is down they stay here until "Retry" succeeds.
    @State private var pending: [Int: AttendanceStatus] = [:]
    @State private var pendingDate: String?
    @State private var saveState: SaveState = .idle
    @State private var isSaving = false
    @State private var saveTask: Task<Void, Never>?

    enum Tab: String, CaseIterable, Identifiable {
        case attendance = "Attendance", roster = "Roster", schedule = "Schedule"
        var id: String { rawValue }
    }

    enum SaveState: Equatable { case idle, saving, saved, failed(String) }

    var body: some View {
        List {
            if let errorMessage {
                Section {
                    Label(errorMessage, systemImage: "exclamationmark.triangle.fill")
                        .foregroundStyle(Theme.absent)
                    Button("Try Again") { Task { await load(date: detail?.selectedDate) } }
                }
            }
            if let detail {
                switch tab {
                case .attendance: attendanceContent(detail)
                case .roster: rosterContent(detail)
                case .schedule: scheduleContent(detail)
                }
            }
        }
        .overlay { if detail == nil && errorMessage == nil { ProgressView() } }
        .safeAreaInset(edge: .top) {
            Picker("View", selection: $tab) {
                ForEach(Tab.allCases) { Text($0.rawValue).tag($0) }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal)
            .padding(.vertical, 8)
            .background(.bar)
        }
        .navigationTitle(summary.name)
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(for: Student.self) { student in
            StudentDetailView(student: student, className: summary.name)
        }
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button { showingCompose = true } label: { Image(systemName: "envelope") }
                    .accessibilityLabel("Message families")
                    .disabled(detail?.students.isEmpty ?? true)
            }
        }
        .sheet(isPresented: $showingCompose) {
            if let detail {
                ComposeMessageView(classId: summary.id, className: summary.name, students: detail.students)
            }
        }
        .searchable(text: $searchText, placement: .navigationBarDrawer(displayMode: .automatic), prompt: "Search students")
        .refreshable { await load(date: detail?.selectedDate) }
        .task { if detail == nil { await load(date: nil) } }
        .onDisappear { Task { await save() } }
    }

    // MARK: - Attendance

    @ViewBuilder
    private func attendanceContent(_ detail: ClassDetail) -> some View {
        Section {
            if detail.sessions.isEmpty {
                Text("No class days are scheduled yet. Today's date is used.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            } else {
                Picker("Class day", selection: dateBinding) {
                    ForEach(detail.sessions) { item in
                        Text("\(SessionDate.short(item.date)) · \(item.eventLabel)").tag(item.date)
                    }
                    if !detail.sessions.contains(where: { $0.date == detail.selectedDate }) {
                        Text(SessionDate.short(detail.selectedDate)).tag(detail.selectedDate)
                    }
                }
            }
            if let note = detail.sessions.first(where: { $0.date == detail.selectedDate })?.description, !note.isEmpty {
                Label(note, systemImage: "text.bubble")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            AttendanceTally(students: detail.students)
            saveStatusRow
        }

        Section {
            if detail.students.contains(where: { $0.status == .unmarked }) {
                Button {
                    markRemainingPresent()
                } label: {
                    Label("Mark everyone else present", systemImage: "checkmark.circle.badge.questionmark")
                }
            }
            ForEach(filtered(detail.students)) { student in
                AttendanceRow(student: student) { status in setStatus(status, for: student.id) }
            }
        } header: {
            Text(detail.classInfo.isAdult ? "Roster" : "Students")
        } footer: {
            Text("Tap ✓ for present or ✕ for absent. Tap again to clear. Changes save automatically.")
        }
    }

    @ViewBuilder
    private var saveStatusRow: some View {
        switch saveState {
        case .idle:
            EmptyView()
        case .saving:
            Label("Saving…", systemImage: "arrow.triangle.2.circlepath")
                .font(.footnote)
                .foregroundStyle(.secondary)
        case .saved:
            Label("All changes saved", systemImage: "checkmark.icloud")
                .font(.footnote)
                .foregroundStyle(Theme.forest)
        case .failed(let message):
            HStack {
                Label(message, systemImage: "icloud.slash")
                    .font(.footnote)
                    .foregroundStyle(Theme.absent)
                Spacer()
                Button("Retry") { Task { await save() } }
                    .buttonStyle(.borderless)
            }
        }
    }

    private var dateBinding: Binding<String> {
        Binding(
            get: { detail?.selectedDate ?? "" },
            set: { newDate in
                guard newDate != detail?.selectedDate else { return }
                Task {
                    await save()
                    guard pending.isEmpty else { return } // keep unsaved marks on the current day
                    await load(date: newDate)
                }
            }
        )
    }

    private func setStatus(_ status: AttendanceStatus, for studentId: Int) {
        guard var detail, let index = detail.students.firstIndex(where: { $0.id == studentId }) else { return }
        if pendingDate != nil && pendingDate != detail.selectedDate { return }
        let newStatus: AttendanceStatus = detail.students[index].status == status ? .unmarked : status
        detail.students[index].status = newStatus
        self.detail = detail
        pending[studentId] = newStatus
        pendingDate = detail.selectedDate
        scheduleSave()
    }

    private func markRemainingPresent() {
        guard let students = detail?.students else { return }
        for student in students where student.status == .unmarked {
            setStatus(.present, for: student.id)
        }
    }

    private func scheduleSave() {
        saveState = .saving
        saveTask?.cancel()
        saveTask = Task {
            try? await Task.sleep(for: .milliseconds(700))
            guard !Task.isCancelled else { return }
            await save()
        }
    }

    private func save() async {
        guard !isSaving, let date = pendingDate, !pending.isEmpty, let client = session.client else { return }
        isSaving = true
        let batch = pending
        saveState = .saving
        do {
            let records = batch.map { AttendanceRecord(studentId: $0.key, status: $0.value) }
            let _: OKResponse = try await client.send(
                "PUT", "classes/\(summary.id)/attendance", body: AttendanceBatch(date: date, records: records)
            )
            for (id, status) in batch where pending[id] == status { pending[id] = nil }
            if pending.isEmpty { pendingDate = nil }
            saveState = .saved
        } catch {
            saveState = .failed(session.handle(error) ?? "Not saved yet")
        }
        isSaving = false
        if !pending.isEmpty, saveState == .saved { await save() }
    }

    // MARK: - Roster

    @ViewBuilder
    private func rosterContent(_ detail: ClassDetail) -> some View {
        let students = filtered(detail.students)
        Section {
            if students.isEmpty {
                Text(searchText.isEmpty ? "No one is on this roster yet." : "No matches.")
                    .foregroundStyle(.secondary)
            }
            ForEach(students) { student in
                NavigationLink(value: student) {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack(spacing: 6) {
                            Text(student.name).font(.body.weight(.medium))
                            StudentBadges(student: student)
                        }
                        Text(rosterSubtitle(student))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }
        } header: {
            Text("\(detail.students.count) on roster")
        }
    }

    private func rosterSubtitle(_ student: Student) -> String {
        var parts: [String] = []
        if let age = student.age { parts.append("Age \(age)") }
        if !student.parentName.isEmpty { parts.append(student.parentName) }
        if let rate = student.attendanceRate { parts.append("\(rate)% attendance") }
        return parts.joined(separator: " · ")
    }

    // MARK: - Schedule

    @ViewBuilder
    private func scheduleContent(_ detail: ClassDetail) -> some View {
        Section("Class") {
            if !detail.classInfo.classTime.isEmpty {
                LabeledContent("When", value: detail.classInfo.classTime)
            }
            if !detail.classInfo.classroom.isEmpty {
                LabeledContent("Room", value: detail.classInfo.classroom)
            }
            if let partner = detail.classInfo.combinedWith {
                LabeledContent("Combined with", value: partner)
            }
            ForEach(detail.classInfo.catechists) { catechist in
                VStack(alignment: .leading, spacing: 2) {
                    Text(catechist.name)
                    if !catechist.email.isEmpty {
                        Text(catechist.email).font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
        }

        Section {
            if detail.sessions.isEmpty {
                Text("No class days scheduled yet.").foregroundStyle(.secondary)
            }
            ForEach(detail.sessions) { item in
                Button {
                    tab = .attendance
                    dateBinding.wrappedValue = item.date
                } label: {
                    HStack(alignment: .top, spacing: 12) {
                        Image(systemName: item.eventSymbol)
                            .foregroundStyle(item.date < SessionDate.today ? Color.secondary : Theme.forest)
                            .frame(width: 24)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(SessionDate.long(item.date))
                                .foregroundStyle(item.date < SessionDate.today ? Color.secondary : Color.primary)
                            Text(item.description.isEmpty ? item.eventLabel : "\(item.eventLabel) · \(item.description)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Spacer()
                        if item.date == detail.selectedDate {
                            Image(systemName: "checkmark").foregroundStyle(Theme.forest)
                        }
                    }
                }
                .tint(.primary)
            }
        } header: {
            Text("Schedule")
        } footer: {
            if detail.sessions.contains(where: { $0.tentative == true }) {
                Text("These dates are estimated from the class time. The office has not published this class's calendar yet.")
            } else {
                Text("Tap a day to take attendance for it.")
            }
        }
    }

    // MARK: - Loading

    private func filtered(_ students: [Student]) -> [Student] {
        let query = searchText.trimmingCharacters(in: .whitespaces)
        guard !query.isEmpty else { return students }
        return students.filter {
            $0.name.localizedCaseInsensitiveContains(query) || $0.parentName.localizedCaseInsensitiveContains(query)
        }
    }

    private func load(date: String?) async {
        guard let client = session.client else { return }
        let query = date.map { [URLQueryItem(name: "date", value: $0)] } ?? []
        do {
            var loaded: ClassDetail = try await client.get("classes/\(summary.id)", query: query)
            // Keep any taps that have not reached the server yet visible after a refresh.
            if pendingDate == loaded.selectedDate {
                for index in loaded.students.indices {
                    if let status = pending[loaded.students[index].id] { loaded.students[index].status = status }
                }
            }
            detail = loaded
            errorMessage = nil
            if pending.isEmpty { saveState = .idle }
        } catch {
            errorMessage = session.handle(error)
        }
    }
}

// MARK: - Components

private struct AttendanceTally: View {
    let students: [Student]

    var body: some View {
        let present = students.filter { $0.status == .present }.count
        let absent = students.filter { $0.status == .absent }.count
        HStack {
            tally("\(present)", "Present", Theme.forest)
            Divider()
            tally("\(absent)", "Absent", Theme.absent)
            Divider()
            tally("\(students.count - present - absent)", "Not marked", .secondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 4)
    }

    private func tally(_ value: String, _ label: String, _ color: Color) -> some View {
        VStack(spacing: 2) {
            Text(value).font(.title2.weight(.semibold)).foregroundStyle(color)
            Text(label).font(.caption).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
    }
}

private struct AttendanceRow: View {
    let student: Student
    let onSet: (AttendanceStatus) -> Void

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text(student.name).font(.body.weight(.medium))
                    StudentBadges(student: student)
                }
                if !student.notes.isEmpty {
                    Label(student.notes, systemImage: "info.circle")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            Spacer()
            statusButton(.present, symbol: "checkmark.circle", color: Theme.forest, label: "Present")
            statusButton(.absent, symbol: "xmark.circle", color: Theme.absent, label: "Absent")
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .contain)
        .accessibilityValue(student.status == .unmarked ? "Not marked" : student.status.rawValue.capitalized)
    }

    private func statusButton(_ status: AttendanceStatus, symbol: String, color: Color, label: String) -> some View {
        let selected = student.status == status
        return Button {
            onSet(status)
        } label: {
            Image(systemName: selected ? "\(symbol).fill" : symbol)
                .font(.title)
                .foregroundStyle(selected ? color : Color.secondary.opacity(0.5))
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .sensoryFeedback(.selection, trigger: selected)
        .accessibilityLabel("\(label), \(student.name)")
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

struct StudentBadges: View {
    let student: Student

    var body: some View {
        HStack(spacing: 4) {
            if student.pending { badge("Pending", .orange) }
            if student.altarServer { badge("Altar server", Theme.gold) }
            if let table = student.table { badge("Table \(table)", Theme.navy) }
        }
    }

    private func badge(_ text: String, _ color: Color) -> some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(color.opacity(0.15), in: Capsule())
            .foregroundStyle(color)
    }
}
